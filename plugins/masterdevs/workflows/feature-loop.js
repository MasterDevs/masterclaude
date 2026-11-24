export const meta = {
  name: 'masterdevs-feature-loop',
  description: 'One RPI-style loop in a single worktree: Research the code and settle the requirements, state the design contract when the feature changes one (STOP for approval), Plan the design (strongest model) then STOP for human approval, and on the build call Implement → Refactor → (Verify ∥ Review) → Iterate. The loop repeats ONLY while critical/high findings or a failed verification remain; medium/low findings are batched into a single closing Polish pass instead of buying another full round. Each phase runs in a fresh context seeded by the prior phase\'s terse artifact, so context stays small and cheap.',
  phases: [
    { title: 'Research', detail: 'clarify requirements, research code/specs, define success criteria' },
    { title: 'Plan', detail: 'design contract when a contract changes, then the handoff-ready plan (playbook patterns + lessons)' },
    { title: 'Implement', detail: 'build the plan step by step' },
    { title: 'Refactor', detail: 'catch refactor opportunities the implementation created' },
    { title: 'Verify', detail: 'exercise against success criteria (runs alongside Review)' },
    { title: 'Review', detail: 'one combined reviewer (+ your roster) over the new code only' },
    { title: 'Iterate', detail: 'loop again only for critical/high or a failed verify; batch the rest' },
    { title: 'Polish', detail: 'apply the batched medium/low revisions once, then re-check' },
  ],
}

// ── args (resolved by the feature skill) ──
// { brief, playbookDir, rosterPath, runDir }  — runDir: a scratch dir for human-readable artifacts.
// On the FIRST call the skill also passes:
//   intent: {outcome, user, whyNow, success, constraint, outOfScope} — confirmed with the user in the
//           skill's interview. Settled scope; Research works against it instead of re-deriving it.
// On the second call the skill also passes:
//   approved:      {research, plan}   — the approved requirements, and the plan as a MANIFEST: its summary
//                  and each step's title and files. The full plan stays in <runDir>/plan.json, where the
//                  build agents read it. (A caller may still pass the whole plan; it is then inlined.)
//   userReviewers: [{name, agentType, model}] — the user roster, already read (saves an agent spawn)
// All three fall back gracefully when absent, so the workflow still runs standalone.
// Between the two, only when the feature changes a contract (a table, an API, a payload, a query, an
// algorithm, the structure of a workflow, a flow, a dependency, a UI surface): the first call stops EARLY with the design contract
// (`awaiting-design-approval`), and a call with startFrom: 'plan' writes the plan against the approved
// contract in <runDir>/design.json. It takes `approved: {research}`.
// Review comments at either stop go back to the Architect, who revises the document it wrote:
//   startFrom: 'design', comments: [text] — revise the contract, then stop for approval again.
//   startFrom: 'plan',   comments: [text] — revise the plan, then stop at the plan gate again.
// Optional on a build call (startFrom: 'implement'):
//   batch:     {index, count, title, steps: [1-based step numbers]} — build only this batch of the plan.
//              Each batch is its own call, so the user can review one while the next is built.
//   revisions: [text] — rework: apply these review comments to work that is already built.
//   forward:   [text] — review comments on an earlier batch that apply to this one.
//   commit:    true   — commit the batch once it is verified.
//   base:      the git ref the batch started from, echoed back for the change review.
//   pluginRoot: this plugin's folder, so agents can run its scripts (hygiene.mjs).
// Optional on the first call:
//   persist: true  — also have one agent write requirements.json and plan.json into runDir. The skill
//                  normally copies them out of the run's own records at no model cost; this is the
//                  fallback for a host where those records cannot be read.
let input = args || {}
if (typeof input === 'string') {
  try { input = JSON.parse(input) } catch (e) {
    throw new Error('feature-loop: args arrived as a non-JSON string — pass it as an object: ' + e.message)
  }
}
const { brief, playbookDir, rosterPath, runDir } = input
if (!brief || !playbookDir) {
  throw new Error('feature-loop requires args.brief and args.playbookDir — got keys: [' + Object.keys(input).join(', ') + ']')
}

// Confirmed intent from the skill's interview, rendered for the Research prompt. Accepts the structured
// object or a pre-formatted restate string.
const intent = input.intent || null
const intentBlock = !intent ? '' : (typeof intent === 'string' ? intent : [
  ['Outcome', intent.outcome], ['User', intent.user], ['Why now', intent.whyNow],
  ['Success', intent.success], ['Constraint', intent.constraint], ['Out of scope', intent.outOfScope],
  ['Verify on', intent.verifyOn],
].filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`).join('\n'))

// Two rounds, not three. Measured across real runs: rounds 2 and 3 cost 50-67% of the budget while the
// findings list never shrank monotonically (one run's criticals doubled in round 2; another's round-3 pass
// broke a verification that had passed twice). Extra rounds churn rather than converge, so the loop now
// buys another round only for critical/high findings or a failed verify — nits go to the Polish pass.
const MAX_ITERATIONS = 2       // outer Implement→Refactor→(Verify ∥ Review)→Iterate loop
const MAX_VERIFY_FIX = 2       // inner Verify↔Implement loop
const MAX_PLAN_REVISIONS = 1   // Plan↔fact-check loop, before the human ever sees the plan
const BLOCKING = new Set(['critical', 'high'])
// The approved artifacts are the agents' structured results, stored as JSON: one copy, written once.
// They used to be written three times — the structured result, a readable file, and that file's
// trailing JSON block — and the time a planning step takes follows the amount its model writes. The
// readable form is now a page a script renders from these files (see scripts/review-page.mjs).
const reqPath = runDir ? `${runDir}/requirements.json` : null
const planFilePath = runDir ? `${runDir}/plan.json` : null
const designPath = runDir ? `${runDir}/design.json` : null
// Measured over 93 real plans: the JSON was 32K characters at the median and 46K at the 90th
// percentile. Every build agent reads the plan again, so a plan past this size is reported at the gate.
const PLAN_CHAR_BUDGET = 48000

// Verification is the most expensive phase in the system — 22% of an average run's tokens, more than
// Implement — and its cost curve is flat: the fifth pass costs as much as the first, because every pass
// re-derives how to run this repo from scratch. Measured over 100 verify agents: 53 tool calls each at
// only 2.5K tokens per call, the most exploratory profile of any phase. The ones that spiral do ~2x
// that (p90 of 229 tool calls) and then hit a wall and get retried from zero — retried agents burned
// 8.7M tokens across all runs, 11% of everything, and 8 of them returned no result at all.
//
// So Verify writes down what it learns, in two places with different lifetimes:
const verifyLogPath = runDir ? `${runDir}/verify-log.md` : null
// ...and how to operate THIS REPO, which is stable across every future run. runDir is
// `<data>/runs/<repo-slug>/<run-id>/`, so its parent is the natural per-repo home. Cross-run learning
// in the same spirit as the Playbook: the second feature in a repo should not rediscover its test command.
const repoNotesPath = runDir ? `${runDir}/../verify-repo-notes.md` : null

// What Verify should already know before it touches anything, and what it owes the next pass.
// The first verification of a run pays the discovery cost; nothing after it should pay again.
const verifyMemory = !verifyLogPath ? `` :
  `\n**Read these before running anything** (either may be absent — then you are the one who creates it):\n` +
  `- ${repoNotesPath} — how to operate THIS REPO: the env setup, how to reach the app or database and how\n` +
  `  to authenticate (seeded test account or dev login), and the\n` +
  `  FASTEST correct way to run tests — the full suite (with its measured runtime), a scoped subset, one\n` +
  `  test — plus what makes runs slow here and when expensive setup (say, a fresh test database) is truly\n` +
  `  required versus reusable. Stable across features. TRUST IT; do not re-derive it.\n` +
  `- ${verifyLogPath} — this run's log: which criteria already passed, and how each was proven.\n\n` +
  `**Then update both**, before you return:\n` +
  `- If anything in the repo notes was wrong or missing, correct it — a stale note costs every future run.\n` +
  `  Keep it short and command-shaped. No feature specifics; they do not generalize.\n` +
  `  If you proved a faster correct invocation than the notes record (a parallel runner mode, reusing\n` +
  `  expensive setup instead of rebuilding it, a narrower scope that proves the same thing), record it WITH\n` +
  `  its measured runtime — the notes should always name the fastest invocation anyone has proven correct.\n` +
  `- Append this pass to the run log: per criterion, the verdict and the exact command that settled it.\n\n` +
  `**Do not go exploring.** If the notes tell you how to run something, run it. If they do not, work it out\n` +
  `ONCE, write it down, and move on. Verification that goes spelunking is the single most expensive failure\n` +
  `mode here: agents that do roughly twice the normal number of tool calls run out of room and get restarted\n` +
  `from nothing, which has cost more than any other single thing this loop does. If you genuinely cannot\n` +
  `establish how to exercise a criterion, mark it unproven with the reason and return — that is a useful\n` +
  `result. Burning the budget hunting for it is not.\n`

// The full test suite is the other place verification money goes — as wall clock, not tokens. Transcript
// analysis across three real runs: one suite run is minutes of pure wait in a real repo, it was being run
// dozens of times per round by every kind of agent, and suite runs plus the loops polling them were
// 70-90% of ALL tool-execution time — the single largest wall-clock cost in the system. Two rules fix
// that without naming any language or test runner:
//   1. Exactly ONE full-suite gate per round, owned by Verify. Mutating agents run scoped tests only.
//   2. A suite pass is a fact about a tree state. Fingerprint the tree when the suite goes green, and
//      never re-run the suite on a fingerprint that already passed.
// The fingerprint is exact and leaves the worktree and real index untouched: it stages the worktree
// (untracked files included, .gitignore respected) into a THROWAWAY index and hashes the resulting tree.
// (It does write throwaway objects into .git/objects — harmless, gc reclaims them.)
// (`mktemp -u` on purpose: git refuses a pre-created empty file as an index, so hand it a fresh name.
// stderr stays visible so a failure is diagnosable, and rm runs even when a step fails.)
const FINGERPRINT_CMD =
  `IDX="$(mktemp -u)"; GIT_INDEX_FILE="$IDX" git add -A >/dev/null && GIT_INDEX_FILE="$IDX" git write-tree; rm -f "$IDX"`

// A failed verification used to mean one thing: the code is wrong, send an engineer. But a database
// that went away, a full disk or a hung suite fails every check the same way, and a fix agent sent at
// that edits a healthy tree until the attempts run out. So Verify rules the environment out FIRST,
// using the repository's own health checks — the same `.masterdevs/preflight.json` the run started
// from — and a suite that goes silent is stopped instead of waited on.
const ENVIRONMENT_RULE =
  `Before you report ANY failure, rule out the ENVIRONMENT: a database or service that is down or ` +
  `unreachable, a missing dependency or credential, a full disk, a port already taken, a suite that hung. ` +
  `Run the repository's own health checks first — if \`.masterdevs/preflight.json\` exists, run each ` +
  `check's \`run\` command and compare the result with its \`expect\` — and re-run one test that has ` +
  `nothing to do with this change. A failure the environment explains goes in \`environment\` ` +
  `{problem, evidence}, NEVER in \`failures\`: no code change can fix it, so it ends the fix loop and ` +
  `goes to the user.\n` +
  `Give every suite run a no-output limit. Send its output to a log file; if the log stops growing for ` +
  `longer than the suite's whole recorded runtime in the repo notes (10 minutes when none is recorded), ` +
  `stop the run and report it under \`environment\`, with the last lines it printed as evidence.\n`

const SUITE_GATE_RULE =
  `\n\n**The full-suite gate.** The full test suite runs only in Verify, and never on a tree it has ` +
  `already passed on — every other agent runs scoped tests only. Before running it, compute the worktree ` +
  `fingerprint (leaves the worktree and real index untouched — it stages into a throwaway index):\n` +
  `  ${FINGERPRINT_CMD}\n` +
  (verifyLogPath
    ? `If the most recent \`suite-green:\` line in ${verifyLogPath} records this exact fingerprint, the ` +
      `suite already passed on this tree — carry it forward as passing instead of re-running it, and note ` +
      `that in the log. `
    : ``) +
  `When the suite passes, recompute the fingerprint — a suite that writes artifacts (coverage files, ` +
  `snapshots) changes the tree, and only the post-run hash is true afterwards` +
  (verifyLogPath
    ? `. Append \`suite-green: <post-run fingerprint> (<suite command>, <runtime>)\` to that log — noting ` +
      `when it differs from the pre-run hash — and `
    : `, and `) +
  `return it as \`suiteFingerprint\` (omit it when the suite did not pass or did not run).`

// A real run changed the user's password so it could log in and verify — locking the user out of their
// own app mid-test. "Risky/destructive" doesn't catch that: it's reversible and it serves the check.
const SHARED_STATE_RULE =
  `\n\nThe local app and database are the user's live workspace — they may be using them right now. ` +
  `Existing data, accounts, and credentials are read-only. Never change a password or take over an ` +
  `account to get access. Need state? Create new, clearly-labeled throwaway records and log them. ` +
  `Anything that would alter existing state goes in \`needsApprovalFor\`. ` +
  `If live verification needs a login you can't obtain via a seeded test account or self-service path, ` +
  `mark those criteria unproven with the blocking reason and return — never wait on the user, never ` +
  `borrow an existing account.`

// Appended to every agent that MUTATES the tree (implement, refactor, verify-fix, polish). Verify gets
// SUITE_GATE_RULE instead — the two rules are the same policy seen from either side of the gate.
const TEST_SCOPE_RULE =
  `\n\nTests: run ONLY tests scoped to what you touched — the tests for your changed code and any directly ` +
  `affected neighbors. Do NOT run the repository's full test suite, not even once "to be safe": a dedicated ` +
  `Verify agent owns it as the round's regression gate, and a full-suite run here is minutes ` +
  `of pure wait that buys nothing the gate won't.` +
  (repoNotesPath
    ? ` Before your first test run, read ${repoNotesPath} (may be absent) — it records this repo's fastest ` +
      `proven test invocations: scoped runs, one test, which expensive setup is reusable. If you prove a ` +
      `faster correct invocation than it records, update it with the measured runtime.`
    : ``)

// ── Schemas ────────────────────────────────────────────────────────────────
const CONTRACT_SURFACES = ['data-model', 'api', 'payload', 'query', 'algorithm', 'workflow', 'flow', 'dependency', 'ui']

const RESEARCH_SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['requirements', 'successCriteria', 'verifyMethod', 'openQuestions', 'contractSurfaces'],
  properties: {
    requirements: { type: 'string' },                 // terse, resolved statement of what to build
    // Which kinds of contract this feature creates or changes. Non-empty means other code or other
    // people will depend on a shape this feature decides — so that shape is written down and approved
    // BEFORE the plan, in the design contract. Empty means there is nothing to agree first.
    contractSurfaces: { type: 'array', items: { type: 'string', enum: CONTRACT_SURFACES } },
    // What research could not settle. Each carries the answer Research recommends, so a question never
    // reaches the user without a default. Only `blocksPlan` ones stop the run; the rest travel into the
    // plan as assumptions and are shown at the one approval gate. Before this, any open question
    // stopped the run — an extra interruption for something the user would have answered "yes, that".
    openQuestions: { type: 'array', items: {
      type: 'object', additionalProperties: false, required: ['question', 'recommended', 'why', 'blocksPlan'],
      properties: {
        question: { type: 'string' },
        recommended: { type: 'string' },              // the answer the plan is built on unless the user says otherwise
        why: { type: 'string' },
        blocksPlan: { type: 'boolean' },              // true only when two plausible answers lead to different plans
      },
    } },
    researchNotes: { type: 'string' },
    successCriteria: { type: 'array', items: {
      type: 'object', additionalProperties: false, required: ['name', 'kind', 'check'],
      properties: {
        name: { type: 'string' },
        kind: { type: 'string', enum: ['happy', 'failure', 'edge'] },
        check: { type: 'string' },                    // how to prove it (test/endpoint/command)
      },
    } },
    verifyMethod: {
      type: 'object', additionalProperties: false,
      required: ['approach', 'dataSource', 'liveCheck', 'needs', 'riskySteps'],
      properties: {
        approach: { type: 'string' },                 // how Verify should exercise this feature live
        // Whether the feature has anything to exercise live. A run that could have been checked live
        // and was not reports `not-proven`, never `passed` — so "none" has to be a stated decision the
        // user approves, not what happens when nobody arranged the check.
        liveCheck: { type: 'string', enum: ['required', 'none'] },
        // Everything the live check depends on, found during research and approved at the plan gate.
        // The most common way a finished run proves nothing is that this list existed only in
        // somebody's head: the data, the service, or the login turned out not to be there.
        needs: { type: 'array', items: {
          type: 'object', additionalProperties: false, required: ['what', 'kind', 'status', 'how'],
          properties: {
            what: { type: 'string' },
            kind: { type: 'string', enum: ['data', 'service', 'account', 'permission'] },
            // ready   it exists here now
            // prepare the run can create it without touching existing state (`how` says how)
            // missing it cannot be obtained from this checkout (`how` says what would supply it)
            status: { type: 'string', enum: ['ready', 'prepare', 'missing'] },
            how: { type: 'string' },
          },
        } },
        // WHERE the proof comes from. The most common way a finished run fails to prove anything is
        // that the check needed data this checkout does not have: "confirmed only against the local
        // database, which holds a single deal", "needs real customer deal data that does not exist
        // locally". Naming the source makes that gap visible at the approval gate instead of at the end.
        dataSource: { type: 'string' },
        riskySteps: { type: 'array', items: { type: 'string' } }, // destructive/irreversible — need approval
      },
    },
  },
}

// Facts about the code that the plan rests on. A plan built on a false one sends an engineer down a
// dead end hours later with nobody watching — measured across real runs, the plan asserting something
// untrue about the code is one of the largest sources of mid-run surprise: it named three readers of a
// value where there were five, prescribed an attribute that exists only on IPv6 (crashing every IPv4
// call), claimed invariants "already exempt" something they didn't, and estimated four affected test
// files where there were roughly five hundred failing tests. Every one of those is settleable by a grep.
const CLAIMS = { type: 'array', items: {
  type: 'object', additionalProperties: false, required: ['claim', 'check', 'ifWrong'],
  properties: {
    claim: { type: 'string' },    // a falsifiable statement about the code as it exists TODAY
    check: { type: 'string' },    // the exact command or file+symbol read that settles it
    ifWrong: { type: 'string' },  // which step breaks, and how
  },
} }

// What the review page shows first. A reviewer said the documents were hard to decide from: no picture,
// open questions buried in prose, and no way to see what a comment had changed. So both documents carry
// one `review` part, and every field in it is required so that each question is asked — an empty list
// is a stated answer ("nothing is open", "this is the first version").
const DIAGRAM = {
  type: 'object', additionalProperties: false, required: ['kind', 'title', 'caption', 'nodes', 'edges'],
  properties: {
    kind: { type: 'string', enum: ['flow', 'sequence', 'state', 'entity'] },
    title: { type: 'string' }, caption: { type: 'string' },
    nodes: { type: 'array', items: {
      type: 'object', additionalProperties: false, required: ['id', 'label'],
      properties: {
        id: { type: 'string' }, label: { type: 'string' }, group: { type: 'string' }, note: { type: 'string' },
        change: { type: 'string', enum: ['', 'new', 'changed', 'removed'] },
        files: { type: 'array', items: { type: 'string' } },    // joins a part to the steps that touch it
        fields: { type: 'array', items: { type: 'string' } },   // the columns of a table
      },
    } },
    edges: { type: 'array', items: {
      type: 'object', additionalProperties: false, required: ['from', 'to', 'label'],
      properties: {
        from: { type: 'string' }, to: { type: 'string' },
        label: { type: 'string' },      // an action: what the first part does to the second
        choice: { type: 'integer' },    // in a decision's diagram: the choice (1-based) this arrow exists under
      },
    } },
  },
}
const REVIEW = {
  type: 'object', additionalProperties: false,
  required: ['title', 'today', 'outcome', 'howItWorks', 'diagram', 'decisions', 'responses'],
  properties: {
    title: { type: 'string' },     // the name of the feature
    today: { type: 'string' },     // the behavior now
    outcome: { type: 'string' },   // the result proposed
    howItWorks: { type: 'array', items: {
      type: 'object', additionalProperties: false, required: ['event', 'starts', 'result'],
      properties: { event: { type: 'string' }, starts: { type: 'string' }, result: { type: 'string' }, needsDecision: { type: 'boolean' } },
    } },
    diagram: DIAGRAM,
    // One entry per open engineering question. The document is written on the recommended choice, so a
    // reviewer who agrees has nothing to do, and one who does not sends back exactly one choice.
    decisions: { type: 'array', items: {
      type: 'object', additionalProperties: false,
      required: ['kind', 'question', 'why', 'example', 'choices', 'recommendation'],
      properties: {
        kind: { type: 'string', enum: ['decision', 'contradiction', 'assumption'] },
        needsDecision: { type: 'boolean' },   // the document is not right until the user answers
        question: { type: 'string' }, why: { type: 'string' }, example: { type: 'string' },
        choices: { type: 'array', items: {
          type: 'object', additionalProperties: false, required: ['label', 'consequence', 'recommended'],
          properties: { label: { type: 'string' }, consequence: { type: 'string' }, recommended: { type: 'boolean' } },
        } },
        recommendation: { type: 'string' },
        sources: { type: 'array', items: {    // a contradiction: the two passages that disagree
          type: 'object', additionalProperties: false, required: ['where', 'says'],
          properties: { where: { type: 'string' }, says: { type: 'string' } },
        } },
        affects: { type: 'array', items: { type: 'string' } },   // steps, criteria and tests the answer changes
        diagram: DIAGRAM,
        answer: { type: 'string' },        // the label the user chose on an earlier version
        invalidated: { type: 'string' },   // why a later change made that answer wrong
      },
    } },
    // After a revision: what became of each comment and each saved decision. Empty on a first version.
    responses: { type: 'array', items: {
      type: 'object', additionalProperties: false, required: ['to', 'disposition', 'changed', 'where', 'open'],
      properties: {
        to: { type: 'string' },
        disposition: { type: 'string', enum: ['applied', 'partly', 'declined', 'answered'] },
        changed: { type: 'string' },
        where: { type: 'array', items: { type: 'string' } },   // "step 3", "decision 2", "diagram", a section name
        open: { type: 'string' },
      },
    } },
  },
}

const PLAN_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['summary', 'steps', 'lenses', 'claims', 'batches', 'review'],
  properties: {
    summary: { type: 'string' },
    review: REVIEW,
    lenses: { type: 'array', items: { type: 'string' } },
    claims: CLAIMS,
    // How a large plan divides into slices that each leave the tree working, are verified on their
    // own, and are committed before the next starts. Empty means one pass is enough. Required so the
    // Architect decides it; the user approves the split at the plan gate.
    batches: { type: 'array', items: {
      type: 'object', additionalProperties: false, required: ['title', 'steps', 'why', 'works'],
      properties: {
        title: { type: 'string' },
        steps: { type: 'array', items: { type: 'integer' } },   // 1-based step numbers
        why: { type: 'string' },                                // why this slice stands alone
        works: { type: 'string' },                              // what works when this slice is complete
      },
    } },
    steps: { type: 'array', items: {
      type: 'object', additionalProperties: false,
      required: ['title', 'intent', 'files', 'acceptance', 'reuse', 'tests'],
      properties: {
        title: { type: 'string' }, intent: { type: 'string' },
        // The tests this step adds, each with the criterion or risk it protects. A test that protects
        // nothing nameable is the one that gets written anyway and maintained forever; asking for the
        // reason here is what keeps it out. Empty when the step adds no test.
        tests: { type: 'array', items: {
          type: 'object', additionalProperties: false, required: ['name', 'protects'],
          properties: { name: { type: 'string' }, protects: { type: 'string' } },
        } },
        files: { type: 'array', items: { type: 'string' } },
        // Resolved, inlined design guidance so the engineer never loads the catalog.
        guidance: { type: 'array', items: { type: 'string' } },
        // What already exists that this step should extend or call instead of writing again — named
        // concretely (file + symbol), or an explicit "nothing fits, writing new because …". Required
        // so the question gets ASKED: the Architect is the only agent that reads the codebase with the
        // whole design in view, so a duplicate it fails to notice becomes one nobody notices.
        reuse: { type: 'array', items: { type: 'string' } },
        acceptance: { type: 'array', items: { type: 'string' } },
      },
    } },
  },
}

// A correction after the fact check: only the steps a false claim reached, each complete, and the claims
// those steps now rest on. `rewrite` says the correction is not local: the whole plan is written again.
const PLAN_CORRECTION_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['rewrite', 'steps', 'claims'],
  properties: {
    rewrite: { type: 'boolean' },
    steps: { type: 'array', items: {
      type: 'object', additionalProperties: false, required: ['number', 'step'],
      properties: { number: { type: 'integer' }, step: PLAN_SCHEMA.properties.steps.items },   // 1-based, in the plan that was checked
    } },
    claims: CLAIMS,
  },
}

// The design contract: the shapes other code and other people will depend on, agreed before the plan.
// One uniform entry per changed surface keeps the document scannable — a reviewer reads "before" and
// "after" for a table exactly as for an endpoint. Everything is required so every question is asked;
// an empty list is a stated answer ("nothing fails differently", "the defaults hold").
const DESIGN_SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['summary', 'sections', 'failureModes', 'quality', 'growth', 'patterns', 'review', 'research'],
  properties: {
    summary: { type: 'string' },   // plain language, for a reader who did not write it
    review: REVIEW,
    // What the Architect read to decide the contract, each fact with where it is. The plan is written by a
    // fresh agent that used to find the same files again; it now starts from these.
    research: { type: 'array', items: {
      type: 'object', additionalProperties: false, required: ['where', 'finding'],
      properties: { where: { type: 'string' }, finding: { type: 'string' } },
    } },
    sections: { type: 'array', items: {
      type: 'object', additionalProperties: false, required: ['kind', 'name', 'change', 'before', 'after'],
      properties: {
        kind: { type: 'string', enum: ['data-model', 'api', 'payload', 'query', 'algorithm', 'workflow', 'flow',
          'dependency', 'ui-hook', 'ui-component'] },
        name: { type: 'string' },
        change: { type: 'string', enum: ['new', 'changed', 'removed'] },
        before: { type: 'string' },   // the shape as the code has it today; "" for new
        after: { type: 'string' },    // the shape this feature leaves; "" for removed
        notes: { type: 'string' },
        uses: { type: 'array', items: { type: 'string' } },      // endpoints a hook or component calls
        states: { type: 'array', items: {                        // every state a component can be in
          type: 'object', additionalProperties: false, required: ['name', 'sketch'],
          properties: { name: { type: 'string' }, sketch: { type: 'string' } },
        } },
        growth: { type: 'string' },   // how time grows with data volume (queries, algorithms)
        inFlight: { type: 'string' }, // a workflow: what happens to executions already running at deploy
      },
    } },
    failureModes: { type: 'array', items: {   // partial failure, retry, two requests at once
      type: 'object', additionalProperties: false, required: ['case', 'behavior'],
      properties: { case: { type: 'string' }, behavior: { type: 'string' } },
    } },
    // Deviations ONLY. The defaults live in the Architect's definition; an empty list means they hold.
    quality: {
      type: 'object', additionalProperties: false, required: ['performance', 'scale', 'security'],
      properties: {
        performance: { type: 'array', items: { type: 'string' } },
        scale: { type: 'array', items: { type: 'string' } },
        security: { type: 'array', items: { type: 'string' } },
      },
    },
    // One real feature shipped workflows whose duration grew far faster than the table they read.
    // Nothing asked how the cost grows, so nothing answered. Now it is a required statement.
    growth: { type: 'array', items: {
      type: 'object', additionalProperties: false, required: ['workflow', 'driver', 'growth', 'evidence'],
      properties: { workflow: { type: 'string' }, driver: { type: 'string' }, growth: { type: 'string' }, evidence: { type: 'string' } },
    } },
    patterns: { type: 'array', items: {   // baseline Playbook patterns that apply, and where
      type: 'object', additionalProperties: false, required: ['pattern', 'appliesTo'],
      properties: { pattern: { type: 'string' }, appliesTo: { type: 'string' } },
    } },
  },
}

// Where the plan and the approved contract disagree. Reported at the plan gate, never patched silently.
const CONTRACT_CHECK_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['differences'],
  properties: {
    differences: { type: 'array', items: {
      type: 'object', additionalProperties: false, required: ['item', 'contract', 'plan', 'soWhat'],
      properties: { item: { type: 'string' }, contract: { type: 'string' }, plan: { type: 'string' }, soWhat: { type: 'string' } },
    } },
  },
}

// Three quality goals, stated as checkable bars rather than aspirations. The agent definitions already
// carried the aspirational versions ("simplest correct solution", "names that need no explanation") and
// the review panel's design/modularity lens has returned ZERO findings across 38 blocking results — so
// exhortation demonstrably does not move this. What moves it is being made to answer a question.
const CRAFT_RULE =
  `Three things this codebase is judged on, in every step you write:\n` +
  `1. **Branching stays low.** A function whose behavior depends on many interacting conditions is the ` +
  `main thing that makes code unreadable later. Use early returns, lookup dispatch, or separate functions ` +
  `for distinct responsibilities when they make the flow clearer; keep explicit branches when easier to follow. If a unit needs more than ~10 decision ` +
  `points, that is the signal to split it — not a target to hit.\n` +
  `2. **Written for a cold reader.** Assume the next person has never seen this file and will not read ` +
  `the diff, the ticket, or this plan. Names communicate domain meaning and computational role. ` +
  `Distinguish identifiers, indexes, objects, collections, and accumulators where confusion is possible; ` +
  `name map contents and keys, and make ambiguous units and aggregation scope explicit. Use consistent ` +
  `repository terminology and only established abbreviations that are clear in context. Make business rules, ` +
  `missing-data policies, and assumptions visible through names and explicit steps; comments explain why ` +
  `a rule exists or an assumption is necessary. Do not force an entire rule into a name. Separate decisions, transformations, and ` +
  `data construction when combining them requires mental unpacking; use meaningful intermediate names. ` +
  `Keep arguments, returns, and initializers simple while preserving evaluation order and conditional execution. ` +
  `Extract a function only when it captures a coherent responsibility and clarifies the caller. ` +
  `Optimize for comprehension over fewer lines; do not mechanically split trivial expressions or scatter the flow.\n` +
  `3. **Reuse before writing, and leave the seam better.** Search for the existing helper, type, or ` +
  `near-twin before authoring a new one — near-duplicates are the dominant source of drift here, where ` +
  `one copy gets fixed and the other silently does not. When you find one, extend it or extract the ` +
  `shared core rather than adding a third copy; when you deliberately duplicate, say why in one line.`

const CLAIMS_RULE =
  `Every plan rests on facts about the code as it exists TODAY, and a plan built on a false one sends an ` +
  `engineer down a dead end hours later with nobody watching. List those facts in \`claims\`: every ` +
  `falsifiable statement your steps depend on — how many call sites read a value, that a symbol you name ` +
  `exists with the signature you use, that an existing invariant already permits what you prescribe, how ` +
  `far the change actually reaches. For each give the exact \`check\` that settles it (a grep AND the count ` +
  `you expect, a file and symbol to read) and \`ifWrong\` — which step breaks, and how.\n` +
  `These are checked against the real code before the human sees this plan, so a claim you are UNSURE of ` +
  `is better listed than omitted — listing it is how you find out. Do not list restatements of the ` +
  `requirements or of your own design intent; only statements about existing code that could turn out false.`

// Are the success criteria satisfiable AT ALL? Verification is the most expensive phase in the system
// — 22% of an average run's tokens, more than Implement — and it costs the same on the fifth pass as
// the first. Point it at an impossible target and that cost compounds: one real run spent ~1.2M tokens
// and five verification passes chasing a dollar figure that WAS the bug being fixed, so correct code
// could never produce it. The same run also carried two criteria that contradicted each other. Both are
// settleable in seconds, by reading, before anyone builds anything.
const CRITERIA_CHECK_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['issues'],
  properties: {
    issues: { type: 'array', items: {
      type: 'object', additionalProperties: false,
      required: ['kind', 'criteria', 'problem', 'evidence', 'soWhat'],
      properties: {
        // contradiction      two criteria cannot both hold
        // unreachable-target a stated value correct code can never produce — classically the CURRENT
        //                    (buggy) output, pasted in as the goal
        // unverifiable       nothing here can settle it; a caveat, not a blocker
        kind: { type: 'string', enum: ['contradiction', 'unreachable-target', 'unverifiable'] },
        criteria: { type: 'array', items: { type: 'string' } },   // names of the criteria involved
        problem: { type: 'string' },
        evidence: { type: 'string' },
        soWhat: { type: 'string' },   // same contract as SO_WHAT, declared below this point
      },
    } },
  },
}
const CRITERIA_BLOCKING = new Set(['contradiction', 'unreachable-target'])

const CLAIM_CHECK_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['results'],
  properties: {
    results: { type: 'array', items: {
      type: 'object', additionalProperties: false, required: ['claim', 'verdict', 'evidence'],
      properties: {
        claim: { type: 'string' },
        // `unverifiable` is first-class on purpose: some claims genuinely cannot be settled from this
        // checkout, and "I am assuming this and could not confirm it here" is a far better thing for
        // the user to read BEFORE approving than a confident guess.
        verdict: { type: 'string', enum: ['verified', 'refuted', 'unverifiable'] },
        evidence: { type: 'string' },
      },
    } },
  },
}

// Two distinct channels for anything an agent notices that isn't its job:
//   escalations — the code surprised us; a human may need to decide. Surfaces at the end; with
//                 status="blocked" it stops the run outright.
//   punted      — small, out of scope, recorded and moved past. NEVER stops the run, never asks.
// Scope questions are NOT valid escalations: those were settled in the interview before the run went dark.
// The report the user reads is written from these fields, and they are the only place the code context
// exists. An agent that says "the sweep matches only the schema prefix of the cache key" has
// answered a question the user never asked. `soWhat` forces the translation here, where it can be done
// correctly — the report step downstream can only paraphrase what it is given.
const SO_WHAT = { type: 'string' }
const SO_WHAT_RULE =
  `\`soWhat\` is ONE sentence, in the vocabulary of the requirements, saying what this means for the ` +
  `people who use the feature and what happens if nobody acts. No file names, no function or symbol ` +
  `names, no identifiers — those belong in the other fields. Write it for someone who has not read the ` +
  `diff and does not intend to. If you cannot state a real consequence, that is a strong sign the item ` +
  `is not worth reporting at all.`

const ESCALATIONS = { type: 'array', items: {
  type: 'object', additionalProperties: false, required: ['issue', 'why', 'soWhat'],
  properties: { issue: { type: 'string' }, why: { type: 'string' }, soWhat: SO_WHAT },
} }
const PUNTED = { type: 'array', items: {
  type: 'object', additionalProperties: false, required: ['item', 'reason'],
  properties: { item: { type: 'string' }, reason: { type: 'string' } },
} }

// The change review the user reads is built from these two lists, and the engineer is the only one
// who knows the answers: WHY a change was made, and where it left the plan. Reconstructing either
// from a diff afterwards is guesswork, so they are required at the source.
const CHANGES = { type: 'array', items: {
  type: 'object', additionalProperties: false, required: ['purpose', 'why', 'step', 'files', 'deviation'],
  properties: {
    purpose: { type: 'string' },                         // one entry per purpose, not per file
    why: { type: 'string' },                             // why the change was needed
    step: { type: 'integer' },                           // 1-based plan step; 0 when it belongs to none
    files: { type: 'array', items: { type: 'string' } },
    deviation: { type: 'string' },                       // what differs from the plan and why; "" when nothing does
  },
} }
const TESTS = { type: 'array', items: {
  type: 'object', additionalProperties: false, required: ['file', 'name', 'protects', 'value', 'valueWhy'],
  properties: {
    file: { type: 'string' }, name: { type: 'string' },
    protects: { type: 'string' },                        // the success criterion or risk the test guards
    // The engineer's own estimate of how much the test is worth keeping — shown to the user as an
    // estimate. `low` is a flag for removal: restates the implementation, duplicates another test,
    // or cannot fail.
    value: { type: 'string', enum: ['high', 'medium', 'low'] },
    valueWhy: { type: 'string' },
  },
} }

const IMPLEMENT_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['status', 'changedFiles', 'notes', 'changes', 'tests'],
  properties: {
    status: { type: 'string', enum: ['done', 'blocked'] },
    changedFiles: { type: 'array', items: { type: 'string' } },
    notes: { type: 'string' },
    changes: CHANGES,
    tests: TESTS,
    escalations: ESCALATIONS,
    punted: PUNTED,
  },
}

const REFACTOR_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['changedFiles', 'applied', 'notes', 'hygiene'],
  properties: {
    changedFiles: { type: 'array', items: { type: 'string' } },
    applied: { type: 'array', items: { type: 'string' } },   // refactors performed
    // What the repository's own lint / format / type / complexity tools said about the changed files.
    // All three lists are empty when the tools were not run (no plugin folder was passed).
    hygiene: {
      type: 'object', additionalProperties: false, required: ['ran', 'fixed', 'remaining'],
      properties: {
        ran: { type: 'array', items: { type: 'string' } },         // tools that ran
        fixed: { type: 'array', items: { type: 'string' } },       // what their own safe fixes changed
        remaining: { type: 'array', items: { type: 'string' } },   // what they still report
      },
    },
    notes: { type: 'string' },
    escalations: ESCALATIONS,
    punted: PUNTED,
  },
}

const VERIFY_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['passed', 'ranLive', 'results', 'failures'],
  properties: {
    passed: { type: 'boolean' },
    // True only when this pass exercised the running feature itself. Required, so the question is
    // answered every time: a suite that passes says nothing about whether the feature works live.
    ranLive: { type: 'boolean' },
    results: { type: 'array', items: {
      type: 'object', additionalProperties: false, required: ['name', 'passed'],
      properties: { name: { type: 'string' }, passed: { type: 'boolean' }, detail: { type: 'string' } },
    } },
    failures: { type: 'array', items: { type: 'string' } },           // concrete failing behaviors to fix
    needsApprovalFor: { type: 'array', items: { type: 'string' } },   // risky steps it declined to run
    // Worktree fingerprint (tree hash) the full suite passed on — see SUITE_GATE_RULE. Lets any later
    // step (the final regression net, a pre-push check in the calling session) skip re-running the suite
    // when the tree hasn't changed since it went green. Absent when the suite didn't pass or didn't run.
    suiteFingerprint: { type: 'string' },
    // Criteria the CODE cannot satisfy — the target itself is wrong. Distinct from `failures`, which
    // are things an engineer can go fix. Sending a fix agent at one of these produces nothing but cost:
    // one real run spent three repair attempts and five verification passes on a dollar figure that was
    // the pre-fix bug. Reporting one here ends the fix loop immediately and routes it to the user.
    impossible: { type: 'array', items: {
      type: 'object', additionalProperties: false, required: ['criterion', 'why'],
      properties: { criterion: { type: 'string' }, why: { type: 'string' } },
    } },
    // Batch builds only: criteria that only a LATER batch can satisfy. They are left out of `passed`
    // and re-judged when their batch is built, so an unfinished feature is not sent to a fix agent.
    notYet: { type: 'array', items: {
      type: 'object', additionalProperties: false, required: ['criterion', 'why'],
      properties: { criterion: { type: 'string' }, why: { type: 'string' } },
    } },
    // How each workflow's time grew between two data volumes, against what the design contract said.
    growth: { type: 'array', items: {
      type: 'object', additionalProperties: false, required: ['workflow', 'measured', 'holds'],
      properties: { workflow: { type: 'string' }, measured: { type: 'string' }, holds: { type: 'boolean' } },
    } },
    // The check could not run because the ENVIRONMENT failed: a database or service is down, a
    // dependency or credential is missing, the disk is full, the suite hung. No code change fixes any
    // of these, so — like `impossible` — one entry here ends the fix loop and goes to the user. Without
    // this class every such failure read as a code failure, and fix agents were sent at a healthy tree.
    environment: { type: 'array', items: {
      type: 'object', additionalProperties: false, required: ['problem', 'evidence'],
      properties: { problem: { type: 'string' }, evidence: { type: 'string' } },
    } },
  },
}

// What the run prepared for the live check before the build started (see `prepare-live-check`).
const PREPARE_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['prepared', 'failed'],
  properties: {
    prepared: { type: 'array', items: {
      type: 'object', additionalProperties: false, required: ['what', 'how'],
      properties: { what: { type: 'string' }, how: { type: 'string' } },   // how: what now exists and how to reach it
    } },
    failed: { type: 'array', items: {
      type: 'object', additionalProperties: false, required: ['what', 'why'],
      properties: { what: { type: 'string' }, why: { type: 'string' } },
    } },
  },
}

const COMMIT_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['sha', 'message', 'problem'],
  properties: {
    sha: { type: 'string' },        // "" when no commit was made
    message: { type: 'string' },
    problem: { type: 'string' },    // why no commit was made; "" on success
  },
}

const FINDINGS_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['findings'],
  properties: {
    findings: { type: 'array', items: {
      type: 'object', additionalProperties: false,
      required: ['severity', 'lens', 'file', 'line', 'summary', 'fix', 'soWhat'],
      properties: {
        severity: { type: 'string', enum: ['critical', 'high', 'medium', 'low'] },
        lens: { type: 'string' },                     // security | performance | design | correctness | ...
        file: { type: 'string' }, line: { type: 'integer' },
        summary: { type: 'string' }, fix: { type: 'string' },
        soWhat: SO_WHAT,                              // plain-language consequence — see SO_WHAT_RULE
      },
    } },
  },
}

const ITERATE_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['decision', 'mustFix', 'polish', 'conflicts', 'deferred'],
  properties: {
    decision: { type: 'string', enum: ['continue', 'stop'] },
    rationale: { type: 'string' },
    // Splitting these is what keeps the loop from churning: only mustFix can buy another full round.
    mustFix: { type: 'array', items: { type: 'string' } },         // from critical/high findings or verify failures
    polish: { type: 'array', items: { type: 'string' } },          // medium/low — batched for the closing Polish pass
    conflicts: { type: 'array', items: {                            // clash with requirements/plan → user decides
      type: 'object', additionalProperties: false, required: ['finding', 'conflictsWith'],
      properties: { finding: { type: 'string' }, conflictsWith: { type: 'string' } },
    } },
    deferred: { type: 'array', items: {                             // decided NOT to address (recorded)
      type: 'object', additionalProperties: false, required: ['finding', 'reason', 'soWhat'],
      properties: { finding: { type: 'string' }, reason: { type: 'string' }, soWhat: SO_WHAT },
    } },
  },
}

const playbookNote =
  `Playbook root: ${playbookDir}. Pattern catalogs: ${playbookDir}/patterns/<domain>/catalog.md (match "Reach for when", ` +
  `honor "Skip when"). Lessons: ${playbookDir}/lessons/<lens>.md. Stage new candidates ONLY to ` +
  `${playbookDir}/patterns/<domain>/candidates.md or ${playbookDir}/lessons/<lens>.candidates.md — never a promoted lane. ` +
  `Curated examples live in the gold lane. There are TWO lanes and the repo's wins on a clash: ` +
  `<repo>/.masterdevs/gold/ (the team's, committed alongside their code — it is NOT under the Playbook ` +
  `root, so check for it separately) and ${playbookDir}/gold/ (this machine's). In each lane that exists: ` +
  `read its INDEX.md, which groups every entry under a "## <domain>" heading (\`ls\` the lane if it has no ` +
  `index yet), then \`grep -il "<pattern or topic>" <lane>/*.md\` to search the entries themselves. Both are ` +
  `plain files, so read them with the two commands above — there is no gold-specific tool to look for. ` +
  `READ an entry file on demand and cite its id, and NEVER write, ` +
  `stage or reindex either lane — only /masterdevs:gold writes them.`

const merge = (a, b) => [...new Set([...(a || []), ...(b || [])])]

// ── When a model stops answering ────────────────────────────────────────────
// agent() returns null when its subagent dies on an API error the runtime's own retries could not get
// past — most often the account is out of usage credits for that model — or when the user skips it.
// The script cannot see which; the run log's "[label] failed: …" line names the cause. Before this, a
// null either threw ("Plan produced no steps") or read as an empty answer: a reviewer that never ran
// counted as a review that found nothing. Now every null is recorded in `agentFailures`, a run with any
// can never report `passed`, and an agent the loop cannot go on without stops it with a plain outcome.
const FALLBACK_MODEL = 'opus'
const agentFailures = []
const noAnswer = (label) => {
  agentFailures.push(label)
  log(`${label} got no answer from its model (often: out of usage credits) — see its log line for the cause`)
}
// A full Verify checks every criterion against the whole tree, so one that answers makes an earlier
// silent Verify moot. Only a full one: a later round's Verify and a re-verify after a fix check just
// what changed. Reviews are never cleared this way, since a later round reviews only its own revisions.
const verifyAnswered = () => {
  for (let i = agentFailures.length - 1; i >= 0; i--) if (/^verify:\d+\.\d+$/.test(agentFailures[i])) agentFailures.splice(i, 1)
}

// The Plan runs on the strongest model, which has its own usage limit. Losing the run to that limit
// wastes the Research work already done, so a Plan that gets no answer is asked once more on the next
// strongest model. (After a user skip this asks again; skipping the retry too stops the run.)
async function withFallback(prompt, opts) {
  const out = await agent(prompt, opts)
  if (out || opts.model === FALLBACK_MODEL) { if (!out) noAnswer(opts.label); return out }
  noAnswer(opts.label)
  log(`retrying ${opts.label} once on ${FALLBACK_MODEL}`)
  const label = `${opts.label} (retry 1)`
  const retry = await agent(prompt, { ...opts, label, model: FALLBACK_MODEL })
  if (!retry) noAnswer(label)
  return retry
}

// The stop for an agent the loop cannot continue without. Finished agents are not lost: resuming the
// run (same script, same args) replays them from the journal and starts at the one that failed.
const stopNoAnswer = (label, extra = {}) => ({
  outcome: 'error',
  reason: 'no-answer',
  failedAgent: label,
  agentFailures,
  notes: `${label} got no answer from its model, so the run stopped there. The most common cause is running ` +
    `out of usage credits; the run log names the actual one. Once the model is available again (or with a ` +
    `different model), resume the run — finished agents are reused, not re-run.`,
  requirementsPath: reqPath,
  planPath: planFilePath,
  ...extra,
})

// Intra-agent context discipline: keeps a single agent lean so it stays in the model's effective zone and
// any runtime auto-compaction is lossless (durable state is already externalized). Appended to the phases
// most prone to context growth (broad research, multi-file implementation, command-heavy verification).
// Appended to every agent that writes code. The run is unattended by design: the user front-loaded the
// interview and the plan gate specifically so they could go do other work. Interrupting them is expensive
// and must be reserved for things that genuinely surprised us.
// Every call that appends this runs as `masterdevs:engineer`, whose definition already carries the full
// two-channel policy and the plain-language rule for writing them. Restating it here would be a second
// copy to keep in sync — and the two would drift, which is worse than either alone. Durable role
// standards live in the agent file; prompts carry the task.
// Which step of how many the engineer is on, for the live status pane. The engineer builds every step
// in one pass, so only it knows; it says so by creating one small file as each step begins, and the
// pane reads that write as it happens. Without a runDir (a standalone run) there is nowhere to put it.
// A step's title is the plan's own. A fix's is not repeated: fixes are raw failure text (paths, commands,
// test names) the pane must never show, so the engineer names each one in plain words instead.
// A resumed run re-runs an agent under the same label, and the Write tool refuses to replace a file it
// has not read, so the rule says to read one that is already there.
const progressRule = (label, kind, titles) => {
  if (!runDir || !titles.length) return ''
  const file = `${runDir}/progress/${label.replace(/[^A-Za-z0-9]+/g, '-')}-<k>.txt`
  const isStep = kind === 'step'
  const title = isStep ? '<its title>' : '<what it fixes, in plain words, 8 words or fewer — no paths, commands, test names or code>'
  const order = isStep
    ? `The steps, in order:\n` + titles.map((t, i) => `${i + 1}. ${String(t).split('\n')[0].slice(0, 80)}`).join('\n')
    : `The fixes are the ${titles.length} listed above, in that order.`
  return `\n\nProgress: the user follows a live status pane. As you START each ${kind}, create the file ${file} ` +
    `with the Write tool (if it already exists from an earlier attempt, Read it first, then write it), containing ` +
    `exactly one line: "${isStep ? 'Step' : 'Fix'} <k> of ${titles.length}: ${title}". ${order}`
}

const CHANNELS =
  `\n\nUse the two channels from your instructions rather than stopping to ask: \`punted\` {item, reason} ` +
  `for anything small or out of scope, \`escalations\` {issue, why, soWhat} when the code contradicted the ` +
  `plan. Keep status="done" if you found a defensible way forward; "blocked" only for a genuine dead end.`

const CONTEXT_DISCIPLINE =
  `\n\nContext discipline: work lean. Read targeted sections (grep, specific symbols) rather than whole large ` +
  `files; externalize durable findings to the artifact or code AS YOU GO instead of holding them in context; ` +
  `keep only what the current step needs. If your context grows large, summarize what you've established into ` +
  `the artifact and continue from that summary rather than re-reading everything.`

// Two calls: the first runs Research+Plan and STOPS for human plan approval; the second (startFrom:
// 'implement') loads the approved (possibly human-edited) artifacts and runs the Implement→Iterate loop.
const startFrom = input.startFrom || 'research'
// The first step was named Refine. A session that loaded the skill before the rename still sends the
// approved requirements under that name, so they are read under either.
const approved = input.approved ? { ...input.approved, research: input.approved.research || input.approved.refine } : null
let research, plan
let claimChecks = null      // per-claim verdicts, surfaced at the approval gate
let criteriaIssues = []     // success criteria that cannot be satisfied, or cannot be checked here
let assumptions = []        // open questions the plan answered with Research's recommended default
const assumptionsBlock = () => !assumptions.length ? `` :
  `Assumptions. Research left these questions open. Build the plan on the recommended answer of each; ` +
  `the user sees them at the approval gate and may change one:\n` +
  assumptions.map((a) => `- ${a.question} → ${a.recommended}`).join('\n') + `\n\n`
// A requirements file written before `liveCheck` existed has none: treat that as required, so an old
// artifact can never turn "nobody checked" into "passed".
const liveMode = (r) => (r && r.verifyMethod && r.verifyMethod.liveCheck === 'none') ? 'none' : 'required'

// What the second call receives in place of the whole plan (see the args note at the top).
const PLAN_MANIFEST_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['summary', 'steps'],
  properties: {
    summary: { type: 'string' },
    steps: { type: 'array', items: {
      type: 'object', additionalProperties: false, required: ['title', 'files'],
      properties: { title: { type: 'string' }, files: { type: 'array', items: { type: 'string' } } },
    } },
  },
}

const PERSIST_SCHEMA = { type: 'object', additionalProperties: false, required: ['written'],
  properties: { written: { type: 'array', items: { type: 'string' } } } }

// The approved design contract exists exactly when research found a contract surface and there is a
// run folder to keep it in. The script cannot look at the disk, so it derives this from the two facts
// it does have, the same way on every call.
const hasDesign = () => !!(designPath && research && (research.contractSurfaces || []).length)
const designBlock = () => !hasDesign() ? `` :
  `The user approved a DESIGN CONTRACT for this feature: the JSON file ${designPath}. Read it before you ` +
  `plan. The plan must build exactly those shapes — the same names, fields, types, flows and component ` +
  `states — and meet its growth statements. Where a step truly has to depart from the contract, say so ` +
  `in that step's \`guidance\` with the reason: a silent difference is a defect, and the plan is checked ` +
  `against the contract before the user sees it. Its \`research\` lists what was already read to decide ` +
  `the contract, each fact with where it is: start from it, and read or search again only for what it ` +
  `does not cover.\n\n`

// What makes the plan reviewable by someone who did not write it, and buildable in slices.
const PLAN_SHAPE_RULE =
  `Your instructions define three more required parts of the plan: \`summary\`, written for a reviewer ` +
  `who did not write it; \`tests\` per step, each with what it protects; and \`batches\`, proposed only ` +
  `when the plan is too large for one pass and left empty otherwise.`

// The review page shows `review` first. The standard is in architect.md, the one place it is stated.
const REVIEW_RULE =
  `Fill \`review\` as the "Written for review" section of your instructions defines it: the name of the ` +
  `feature, what happens today and after, a diagram of the whole change, and one decision for each open ` +
  `question, with a concrete example and your recommendation. Write the document on the recommended ` +
  `choice of each decision. Where two sources disagree, make it a decision that quotes both — never ` +
  `choose a side without saying so.`

// With an agreed design the reader has already seen what changes and how it works. A plan that wrote it
// all again made the two pages look the same, and the user waited while it was written. So the review
// part of such a plan holds only what the plan adds.
const planReviewRule = () => !hasDesign() ? REVIEW_RULE :
  `Fill \`review\` for a reader who has ALREADY agreed the design contract, as the "Written for review" ` +
  `section of your instructions defines for a plan that follows a contract. The contract says what happens ` +
  `today, what happens after, and how it works: do not write those again. Leave \`today\` and ` +
  `\`howItWorks\` empty, and give \`outcome\` in one sentence. In \`diagram\`, draw the build: which ` +
  `step or batch builds which part of the contract. In \`decisions\`, give only the questions this plan ` +
  `opens, and never ask again what the contract settled. Write the plan on the recommended choice of each ` +
  `decision.`

const PLAN_SIZE_RULE =
  `Size. Every agent that builds from this plan reads all of it, and the time this step takes follows the ` +
  `amount you write. Keep the whole plan under about ${PLAN_CHAR_BUDGET} characters of JSON: one spec line ` +
  `per design decision, no restated requirements, no instruction repeated across steps. If the work cannot ` +
  `be specified in that space, say so in \`summary\` rather than cutting a step short. \`review\` is read ` +
  `by the user, not by the build, and does not count toward this size.`

// The size the build pays for: every part of the plan that a build agent reads. `review` is for the user.
const buildPart = (p) => ({ ...p, review: undefined })

// ── A local correction after the fact check ─────────────────────────────────
// A false claim is most often local: a count or a name that one or two steps used. Writing the whole plan
// again for that took as long as writing it the first time, with the user waiting. So the Architect is
// asked first for only the steps the claim reached. The answer is used only when it is exactly that:
// complete steps, each at a number the plan has, each once. Anything else, or the Architect saying the
// correction is not local, and the whole plan is written again.
const applyCorrection = (p, fix) => {
  const steps = (fix && fix.steps) || []
  if (!fix || fix.rewrite || !steps.length) return null
  const numbers = steps.map((x) => x.number)
  if (new Set(numbers).size !== numbers.length) return null
  if (numbers.some((n) => n < 1 || n > p.steps.length)) return null
  const next = p.steps.slice()
  for (const x of steps) next[x.number - 1] = x.step
  // Only the claims the corrected steps rest on are checked again; every other claim keeps its verdict.
  return { ...p, steps: next, claims: fix.claims || [] }
}

// ── Review comments on a document the user has already seen ─────────────────
// Every stop shows one review page, and the page sends back comments. At the design and plan stops a
// comment is acted on by the agent that wrote the document: it reads its own earlier version from the
// run folder, applies what the user asked, and returns the whole document again for another look.
const reviewComments = Array.isArray(input.comments) ? input.comments.filter(Boolean) : []
const commentsBlock = (file, noun) => (!reviewComments.length || !file) ? `` :
  `The user has REVIEWED an earlier version of this ${noun} — the JSON file ${file}. Read it first. These ` +
  `are their comments and the decisions they saved:\n${reviewComments.map((c) => `- ${c}`).join('\n')}\n` +
  `Apply every one, keep everything they did not comment on, and return the COMPLETE revised ${noun}. ` +
  `Answer each one in \`review.responses\`, keep each saved decision with its \`answer\`, and mark an ` +
  `earlier answer that this revision makes wrong as \`invalidated\` — as the "When the user sends review ` +
  `comments" section of your instructions defines. A comment you cannot meet is \`declined\` with the ` +
  `reason — never drop one silently.\n\n`
const designLabel = startFrom === 'design' ? 'design:revised' : 'design'

  // ── Design contract — only when the feature changes one ───────────────────
  // Tables, request and response bodies, payloads, query shapes, flows: once code depends on them they
  // are the expensive things to change, and in a plan they sit buried inside step guidance where a
  // reviewer cannot see them side by side. So they are stated on their own, in full, and approved
  // BEFORE the plan is written — and the plan is then checked against them. A feature that changes
  // none of them skips this entirely: no agent, no stop.
  // It needs a run folder, because the approved contract has to outlive this call.
async function designStop() {
  const surfaces = research.contractSurfaces || []
  if (surfaces.length && !designPath) log('no run folder — the design contract step is skipped')
  if (surfaces.length && designPath) {
    phase('Plan')
    const design = await withFallback(
      `You are the Architect. Before any plan is written, state this feature's DESIGN CONTRACT: the shapes ` +
      `that other code and other people will depend on. The user approves it, and the plan is then checked ` +
      `against it — so decide here. Follow the "Design contract" section of your instructions.\n\n` +
      commentsBlock(designPath, 'contract') +
      `Requirements:\n${research.requirements}\n\n` +
      `Success criteria:\n${JSON.stringify(research.successCriteria, null, 2)}\n\n` +
      assumptionsBlock() +
      // The standard itself — full shapes, component states, growth, failure cases, the default quality
      // rules — is in architect.md, the one place it is stated. This prompt carries only the task.
      `Research found that this feature creates or changes: ${surfaces.join(', ')}. State one section per ` +
      `new or changed surface, and nothing the feature leaves alone. \`quality\` holds ONLY departures ` +
      `from the defaults your instructions list. Fill \`research\` as that section defines it: the plan ` +
      `starts from it.\n\n` + REVIEW_RULE + `\n\n${playbookNote}`,
      { label: designLabel, phase: 'Plan', schema: DESIGN_SCHEMA, agentType: 'masterdevs:architect', model: 'fable' }
    )
    if (!design) return stopNoAnswer(designLabel, { requirements: research.requirements })
    if (input.persist) {
      const kept = await agent(
        `Write these two JSON documents to disk EXACTLY as given — same keys, same values, nothing added, ` +
        `nothing reworded, nothing left out. Create the folder if it is missing. Then read each file back ` +
        `and confirm it parses as JSON.\n\n` +
        `1) ${reqPath}\n${JSON.stringify(research)}\n\n2) ${designPath}\n${JSON.stringify(design)}`,
        { label: 'persist-artifacts', phase: 'Plan', agentType: 'general-purpose', model: 'sonnet', schema: PERSIST_SCHEMA }
      )
      if (!kept) noAnswer('persist-artifacts')
    }
    // STOP for approval of the contract. The plan is written on the next call (startFrom: 'plan').
    log(`Design contract ready (${design.sections.length} surface(s)) — stopping for human approval`)
    return {
      outcome: 'awaiting-design-approval',
      summary: design.summary,
      surfaces,
      sectionCount: design.sections.length,
      kinds: [...new Set(design.sections.map((x) => x.kind))],
      qualityDeviations: design.quality.performance.length + design.quality.scale.length + design.quality.security.length,
      growth: design.growth,
      assumptions,
      liveCheck: { mode: liveMode(research), needs: (research.verifyMethod && research.verifyMethod.needs) || [] },
      agentFailures,
      requirementsPath: reqPath,
      designPath,
      outputTokens: (typeof budget !== 'undefined' && budget) ? budget.spent() : undefined,
    }
  }
  return null
}

if (startFrom === 'implement') {
  // ── Resume after plan approval: use the artifacts the skill already read, else load them ──
  phase('Plan')
  let loaded = (approved && approved.research && approved.plan) ? approved : null
  if (loaded) {
    log('using approved artifacts passed in args')
  } else {
    // The loader returns the plan as a manifest, not the plan: copying a whole plan back out through
    // a model cost ~69K tokens per run, to move text that was already on disk.
    loaded = await agent(
      `Read these two JSON files. They are authoritative and may have been human-edited since approval. ` +
      `Modify nothing.\n1) Requirements: ${reqPath}\n2) Plan: ${planFilePath}\n` +
      `Return {research, plan}. \`research\` is the requirements file's content, leaving out \`researchNotes\`. ` +
      `\`plan\` is ONLY the plan's \`summary\` and, for each step in order, its \`title\` and \`files\` — ` +
      `do not copy any other part of the plan: the agents that build from it read the file themselves.`,
      { label: 'load-approved', phase: 'Plan', agentType: 'general-purpose', model: 'sonnet',
        schema: { type: 'object', additionalProperties: false, required: ['research', 'plan'],
          properties: { research: RESEARCH_SCHEMA, plan: PLAN_MANIFEST_SCHEMA } } }
    )
  }
  if (!loaded) { noAnswer('load-approved'); return stopNoAnswer('load-approved') }
  if (!loaded.research || !loaded.plan) throw new Error(`Could not load approved artifacts from ${runDir}`)
  research = loaded.research
  plan = loaded.plan
  if (!Array.isArray(plan.steps) || plan.steps.length === 0) throw new Error('The approved plan has no steps')
} else {
 if (startFrom === 'plan' || startFrom === 'design') {
  // ── Resume at the plan (after design approval) or at the contract (the user sent comments on it):
  //    the requirements arrive in args, else one agent reads them ──
  phase('Plan')
  research = (approved && approved.research) || null
  if (!research) {
    const loadedReq = await agent(
      `Read the JSON file ${reqPath}. It is authoritative and may have been human-edited since approval. ` +
      `Modify nothing. Return {research}: the file's content, leaving out \`researchNotes\`.`,
      { label: 'load-requirements', phase: 'Plan', agentType: 'general-purpose', model: 'sonnet',
        schema: { type: 'object', additionalProperties: false, required: ['research'], properties: { research: RESEARCH_SCHEMA } } }
    )
    if (!loadedReq) { noAnswer('load-requirements'); return stopNoAnswer('load-requirements') }
    research = loadedReq.research
  }
  assumptions = (research.openQuestions || []).filter((q) => !q.blocksPlan)
  if (startFrom === 'design') {
    const revisedDesign = await designStop()
    if (revisedDesign) return revisedDesign
    throw new Error(`feature-loop: startFrom: 'design' needs a run folder and requirements that name a contract surface`)
  }
 } else {
  // ── Phase: Research ──
  phase('Research')
  research = await agent(
    `You are refining requirements for a feature — objective research only, no implementation opinions yet.\n\n` +
    `Feature brief:\n${brief}\n\n` +
    (intentBlock
      ? `The user already confirmed this intent in an interview. It is SETTLED — restate it faithfully as your ` +
        `\`requirements\` (enrich with code specifics; never widen, narrow, or reopen scope). Honor "Out of scope" ` +
        `as a hard boundary.\n\nConfirmed intent:\n${intentBlock}\n\n`
      : ``) +
    `Read the relevant code, specs, product/UI notes, and existing behavior. ` +
    (intentBlock ? `` : `Resolve the brief into a clear, terse \`requirements\` statement. `) +
    `List in \`openQuestions\` what your research could not settle` +
    (intentBlock
      ? ` — something in the CODE that the interview could not have anticipated. Scope and preference ` +
        `questions are already answered above; do not reopen them. `
      : ` from the code and specs. `) +
    `Give every question the answer you \`recommended\` and \`why\`. Set \`blocksPlan\` to true ONLY when two ` +
    `plausible answers lead to DIFFERENT plans and nothing in the code, the specs or the brief favors one: ` +
    `that stops the run and asks the user. Every other question travels on with its recommended answer as an ` +
    `assumption — the plan is built on it, and the user sees it at the one approval gate. Leave the list ` +
    `empty if there are none.` +
    ` List in \`contractSurfaces\` every kind of contract this feature creates or changes: data-model ` +
    `(tables, columns, stored shapes), api (requests and responses), payload (network or event messages), ` +
    `query (a query whose result shape or cost changes), algorithm, workflow (the structure of a workflow ` +
    `that a workflow engine or job orchestrator runs: its steps and their order, child workflows, the ` +
    `messages it accepts, its timers, its retry and timeout rules), flow (a sequence or process across ` +
    `components), dependency (a new or changed dependency between modules, or on a library or service), ui ` +
    `(hooks, components, their properties). Leave it empty only when the change touches none of them.` +
    ` Define \`successCriteria\` — concrete happy / ` +
    `failure / edge behaviors with how to prove each — and a \`verifyMethod\`: how to exercise this feature live ` +
    `(app, endpoints, integration), listing any \`riskySteps\` that are destructive/irreversible and must not run ` +
    `without human approval.\n` +
    `\`verifyMethod.liveCheck\` is "required" whenever the feature has behavior that can be exercised live — an ` +
    `app, an endpoint, a job, a command. It is "none" only when there is no live surface at all; say why in ` +
    `\`approach\`. A run whose live check was required and did not happen reports "not proven", never "passed".\n` +
    `List in \`verifyMethod.needs\` everything that live check depends on — data, services, accounts, ` +
    `permissions — one entry each, with a \`status\` you CHECKED rather than assumed: "ready" (it exists here ` +
    `now), "prepare" (the run can create it without touching existing state; \`how\` says exactly how), or ` +
    `"missing" (it cannot be obtained from this checkout; \`how\` says what would supply it). The user approves ` +
    `this list before anything is built, and the run prepares it before the build starts — a need you leave ` +
    `out is one nobody arranges.\n` +
    `\`verifyMethod.dataSource\` must name WHERE the proof comes from — the fixture, seeded database, named ` +
    `record, or service — and state plainly if this checkout cannot reach it. ` +
    (intent && intent.verifyOn
      ? `The user named it: "${intent.verifyOn}". Honor that. If it is not reachable from here, say so in ` +
        `\`dataSource\` rather than silently substituting something else.\n`
      : `Do not claim a check is possible locally without saying what it runs against.\n`) +
    CONTEXT_DISCIPLINE,
    { label: 'research', phase: 'Research', schema: RESEARCH_SCHEMA, agentType: 'general-purpose', model: 'sonnet' }
  )
  if (!research) { noAnswer('research'); return stopNoAnswer('research') }
  // Only a question whose answers lead to different plans stops the run. The rest become assumptions.
  const blockingQuestions = (research.openQuestions || []).filter((q) => q.blocksPlan)
  assumptions = (research.openQuestions || []).filter((q) => !q.blocksPlan)
  if (blockingQuestions.length) {
    log(`Research has ${blockingQuestions.length} question(s) that change the plan — stopping for the user`)
    return { outcome: 'needs-clarification', openQuestions: blockingQuestions, assumptions,
      requirements: research.requirements, requirementsPath: reqPath }
  }
  log(`requirements resolved; ${research.successCriteria.length} success criteria` +
    (assumptions.length ? `; ${assumptions.length} assumption(s) carried to the plan gate` : ``))

  const designStopped = await designStop()
  if (designStopped) return designStopped
 }

  // ── Phase: Plan (strongest model) ──
  // The criteria check rides alongside the Architect rather than gating it: both read only Research's
  // output, so running them concurrently costs no wall clock in the common case where the criteria are
  // fine — and the user is waiting through this phase.
  phase('Plan')
  const planned = await parallel([
    () => withFallback(
    `You are the Architect. Produce a handoff-ready implementation plan for another engineer to execute.\n\n` +
    `Requirements:\n${research.requirements}\n\n` +
    `Success criteria:\n${JSON.stringify(research.successCriteria, null, 2)}\n\n` +
    assumptionsBlock() +
    designBlock() +
    commentsBlock(planFilePath, 'plan') +
    `${playbookNote}\n\n` +
    `Prioritize, in order: correct design patterns, modularity, reusability, maintainability, readability. RESOLVE ` +
    `the design — for each step inline concrete \`guidance\` (the pattern/refactor and HOW to apply it here), so the ` +
    `engineer never loads the catalog. Reuse existing abstractions over inventing new ones. Be TERSE — a spec, not ` +
    `an essay; the plan is re-read each iteration. Order steps for a single engineer to build in one pass.\n\n` +
    CRAFT_RULE + `\n\n` +
    `You are the only agent that reads this codebase with the whole design in view, so **you** decide reuse: ` +
    `for every step, fill \`reuse\` with the existing helpers, types, or near-twins it should extend or call ` +
    `instead of writing again — named concretely, file and symbol. **Search the whole repository, not just ` +
    `the files this step touches**; the thing worth reusing is usually in a module the feature never opens, ` +
    `which is exactly why it gets written twice. Go look; do not answer from memory. If ` +
    `nothing fits, say so explicitly and why ("nothing existing handles X because …"). An empty answer is not ` +
    `an option: a duplicate you fail to notice here is one nobody notices, and it ships as a second copy that ` +
    `drifts from the first.\n\n` +
    CLAIMS_RULE + `\n\n` + PLAN_SHAPE_RULE + `\n\n` + planReviewRule() + `\n\n` + PLAN_SIZE_RULE,
    { label: 'plan', phase: 'Plan', schema: PLAN_SCHEMA, agentType: 'masterdevs:architect', model: 'fable' }
    ),
    () => agent(
      `You are checking whether a feature's success criteria can be satisfied AT ALL, before anyone ` +
      `builds against them. You are strictly READ-ONLY: read code, run read-only queries, change nothing.\n\n` +
      `Everything after this check runs unattended, and verification is the most expensive phase there ` +
      `is — pointed at an impossible target it will burn hours proving correct code wrong. Report only:\n\n` +
      `  contradiction       two or more criteria that cannot both hold. Say which, and why they are ` +
      `exclusive. Watch for one criterion requiring a value to CHANGE while another requires that same ` +
      `value to stay identical.\n` +
      `  unreachable-target  a stated value correct code can never produce. The classic case: the number ` +
      `is the CURRENT output — i.e. the bug being fixed, pasted in as the goal. So for every concrete ` +
      `numeric or string target, go compute what the code produces TODAY. If it already reproduces the ` +
      `target exactly, that is near-proof the criterion is asking to preserve the defect; say so.\n` +
      `  unverifiable        nothing available here can settle it (needs production data, a live ` +
      `service, credentials). Say what WOULD settle it.\n\n` +
      `Do NOT report criteria that are merely hard, vague, or that you would have worded differently — ` +
      `only ones that are impossible, self-contradictory, or uncheckable. Return an empty list if the ` +
      `criteria are sound; that is the expected outcome and there is no credit for finding something.\n\n` +
      `Requirements:\n${research.requirements}\n\n` +
      `Success criteria:\n${JSON.stringify(research.successCriteria, null, 2)}\n\n` +
      `Verify method:\n${JSON.stringify(research.verifyMethod, null, 2)}\n\n` + SO_WHAT_RULE + CONTEXT_DISCIPLINE,
      { label: 'check-criteria', phase: 'Plan', schema: CRITERIA_CHECK_SCHEMA,
        agentType: 'general-purpose', model: 'sonnet' }
    ),
  ])
  plan = planned[0]
  if (!planned[1]) noAnswer('check-criteria')
  criteriaIssues = ((planned[1] && planned[1].issues) || [])
  if (!plan) return stopNoAnswer('plan', { requirements: research.requirements })
  if (!plan.steps || plan.steps.length === 0) throw new Error('Plan produced no steps')

  // A contradictory or impossible criterion poisons everything downstream, and only the user can settle
  // it — so this stops here rather than surfacing as a caveat the user might approve past. This is the
  // exact failure that cost one real run 5.8M tokens across two full loops.
  const blockingCriteria = criteriaIssues.filter((i) => CRITERIA_BLOCKING.has(i.kind))
  if (blockingCriteria.length) {
    log(`${blockingCriteria.length} success criterion/criteria cannot be satisfied — stopping for the user`)
    return {
      outcome: 'needs-clarification',
      // Same shape as Research's questions, so the user always gets a default to accept or change.
      openQuestions: blockingCriteria.map((i) => ({
        question: `${i.kind === 'contradiction' ? 'Contradictory criteria' : 'Impossible target'} ` +
          `(${(i.criteria || []).join(', ')}): ${i.problem}`,
        recommended: i.kind === 'contradiction'
          ? 'Keep one of the criteria, or restate them so both can hold.'
          : 'Replace the target with the value correct code produces.',
        why: i.evidence,
        blocksPlan: true,
      })),
      criteriaIssues,
      requirements: research.requirements,
      requirementsPath: reqPath,
      planPath: planFilePath,
      outputTokens: (typeof budget !== 'undefined' && budget) ? budget.spent() : undefined,
    }
  }

  // ── Fact-check the plan BEFORE the human sees it ──────────────────────────
  // This is the one place work is deliberately added to the window the user is waiting in. It buys
  // that back many times over: every claim settled here is a claim that would otherwise be discovered
  // false hours later, in the dark, by an agent that has to improvise around it alone.
  let planRevisions = 0
  let settled = []   // verdicts of an earlier check that a local correction left standing
  while (plan.claims && plan.claims.length) {
    const checked = await agent(
      `You are fact-checking an implementation plan BEFORE a human approves it and agents build from it ` +
      `unattended. You are strictly READ-ONLY: run the checks, read the code, change nothing.\n\n` +
      `For each claim, run its \`check\` — or a better one, if the stated check is wrong — and return a verdict:\n` +
      `  verified     the claim holds. Quote the evidence (the count you got, the signature you read).\n` +
      `  refuted      the claim is false. Say what is actually true.\n` +
      `  unverifiable it cannot be settled from this checkout (needs production data, a running service,\n` +
      `               credentials). Say what WOULD settle it.\n\n` +
      `Be adversarial about counts and names: "three call sites" means exactly three — go count them. A ` +
      `symbol the plan names must exist, with that name and that signature. An invariant the plan says ` +
      `"already permits" something must be read, not assumed. Never mark a claim verified because it is ` +
      `plausible; plausible-but-false is exactly what this step exists to catch. Prefer \`unverifiable\` ` +
      `over a guess.\n\n` +
      `Claims:\n${JSON.stringify(plan.claims, null, 2)}\n` + CONTEXT_DISCIPLINE,
      { label: `verify-plan:${planRevisions + 1}`, phase: 'Plan', schema: CLAIM_CHECK_SCHEMA,
        agentType: 'general-purpose', model: 'sonnet' }
    )
    if (!checked) { noAnswer(`verify-plan:${planRevisions + 1}`); break }
    claimChecks = settled.concat(checked.results || [])
    const refuted = claimChecks.filter((r) => r.verdict === 'refuted')
    const unverifiable = claimChecks.filter((r) => r.verdict === 'unverifiable')
    log(`plan claims: ${claimChecks.length - refuted.length - unverifiable.length} verified, ` +
      `${refuted.length} refuted, ${unverifiable.length} unverifiable`)
    if (!refuted.length || planRevisions >= MAX_PLAN_REVISIONS) break

    planRevisions++
    log(`${refuted.length} claim(s) refuted — correcting the plan`)
    const fix = await agent(
      `Your plan rested on claims about the code that turned out to be FALSE. Correct it.\n\n` +
      `Refuted claims, with what is actually true:\n${JSON.stringify(refuted, null, 2)}\n\n` +
      `Previous plan:\n${JSON.stringify(buildPart(plan), null, 2)}\n\n` +
      `Return ONLY what changes. In \`steps\`: each step that depended on a refuted claim, complete, with ` +
      `its 1-based \`number\` in the previous plan. Every step you do not return stays exactly as it is. ` +
      `In \`claims\`: the claims the corrected steps now rest on, in place of the refuted ones. Do not ` +
      `repeat a claim that was verified.\n` +
      `Set \`rewrite\` to true and return no steps when the correction is NOT local: a step has to be ` +
      `added, removed or moved, the batches change, or \`summary\` or \`review\` would no longer say ` +
      `what the plan does. The whole plan is then written again.\n\n` + designBlock() + CLAIMS_RULE,
      { label: 'plan:corrected', phase: 'Plan', schema: PLAN_CORRECTION_SCHEMA, agentType: 'masterdevs:architect', model: 'fable' }
    )
    const corrected = applyCorrection(plan, fix)
    if (corrected) {
      log(`${fix.steps.length} step(s) corrected in place — the rest of the plan is unchanged`)
      // A refuted claim is gone with the step text that made it; its verdict does not go to the gate.
      settled = claimChecks.filter((r) => r.verdict !== 'refuted')
      claimChecks = settled
      plan = corrected
      continue
    }

    // A plan resting on a false premise is often wrong in its structure, not just in that one line —
    // so when the correction is not local this goes back to the Architect for the whole plan.
    log(`the correction is not local — writing the plan again`)
    settled = []
    const revised = await withFallback(
      `Your plan rested on claims about the code that turned out to be FALSE. Revise it.\n\n` +
      `Refuted claims, with what is actually true:\n${JSON.stringify(refuted, null, 2)}\n\n` +
      `Previous plan:\n${JSON.stringify(plan, null, 2)}\n\n` +
      `Rework every step that depended on a refuted claim — the fix is often structural, not a one-line ` +
      `correction, so do not simply patch the wording. Leave steps that did not depend on them byte-identical. ` +
      `Return the COMPLETE revised plan, and bring \`review\` in line with it.\n\n` + designBlock() + CLAIMS_RULE + `\n\n` + PLAN_SHAPE_RULE + `\n\n` + planReviewRule() + `\n\n` + PLAN_SIZE_RULE,
      { label: 'plan:revised', phase: 'Plan', schema: PLAN_SCHEMA, agentType: 'masterdevs:architect', model: 'fable' }
    )
    if (!revised || !revised.steps || !revised.steps.length) break
    plan = revised
  }

  // ── Does the plan build the contract the user approved? ────────────────────
  // Run once, on the final plan. A difference is reported at the gate with its consequence; the user
  // decides whether the plan or the contract is the one to change.
  let contractDifferences = []
  if (hasDesign()) {
    const contract = await agent(
      `You are checking an implementation plan against the design contract the user ALREADY APPROVED. You ` +
      `are strictly READ-ONLY.\n\nThe contract is the JSON file ${designPath}. Read it first.\n\n` +
      `Report every place the plan would build something DIFFERENT from the contract: a field, column or ` +
      `property with another name or type, or missing, or added; a request, response or payload shaped ` +
      `differently; a flow with steps in another order; a contract surface no step builds; a component ` +
      `state the plan never handles; a growth statement the planned approach cannot meet. For each, quote ` +
      `what the \`contract\` says, what the \`plan\` says, and the consequence in \`soWhat\`.\n` +
      `Do NOT report wording differences, or detail the plan adds that the contract does not cover. An ` +
      `empty list is the expected answer.\n\n` +
      `Plan:\n${JSON.stringify(buildPart(plan), null, 2)}\n\n` + SO_WHAT_RULE + CONTEXT_DISCIPLINE,
      { label: 'check-contract', phase: 'Plan', schema: CONTRACT_CHECK_SCHEMA, agentType: 'general-purpose', model: 'sonnet' }
    )
    if (!contract) noAnswer('check-contract')
    contractDifferences = (contract && contract.differences) || []
    if (contractDifferences.length) log(`${contractDifferences.length} difference(s) between the plan and the approved contract — reported at the gate`)
  }

  const planChars = JSON.stringify(buildPart(plan)).length
  if (planChars > PLAN_CHAR_BUDGET) log(`plan is ${planChars} characters, over the ${PLAN_CHAR_BUDGET} budget — reported at the gate`)

  // Fallback only (see `persist` in the args note): one cheap agent copies both results to disk.
  if (input.persist && runDir) {
    const persisted = await agent(
      `Write these two JSON documents to disk EXACTLY as given — same keys, same values, nothing added, ` +
      `nothing reworded, nothing left out. Create the folder if it is missing. Then read each file back ` +
      `and confirm it parses as JSON.\n\n` +
      `1) ${reqPath}\n${JSON.stringify(research)}\n\n2) ${planFilePath}\n${JSON.stringify(plan)}`,
      { label: 'persist-artifacts', phase: 'Plan', agentType: 'general-purpose', model: 'sonnet', schema: PERSIST_SCHEMA }
    )
    if (!persisted) noAnswer('persist-artifacts')
  }

  // STOP for human plan approval — the Implement→Iterate loop runs on the next call (startFrom:'implement').
  log('Plan ready — stopping for human approval')
  return {
    outcome: 'awaiting-plan-approval',
    summary: plan.summary,
    stepCount: plan.steps.length,
    // What research left open, with the answer the plan was built on. The user may change one here.
    assumptions,
    // What the live check depends on. The user approves it now; the build call prepares it first.
    liveCheck: { mode: liveMode(research), needs: (research.verifyMethod && research.verifyMethod.needs) || [] },
    planSize: { chars: planChars, budget: PLAN_CHAR_BUDGET, over: planChars > PLAN_CHAR_BUDGET },
    // Where the plan departs from the approved design contract (empty when there is no contract).
    contractDifferences,
    designPath: hasDesign() ? designPath : null,
    // How the Architect proposes to divide the build. The user approves the split here.
    batches: plan.batches || [],
    // What the plan assumed, and which of it survived contact with the code. `unverifiable` entries are
    // the ones worth the user's eye: the plan is proceeding on an assumption nobody could confirm here.
    claimChecks,
    criteriaIssues,   // survivors are `unverifiable` only — blocking kinds returned above
    planRevised: planRevisions > 0,
    agentFailures,    // checks that got no answer: their silence is not a pass
    dataSource: (research.verifyMethod && research.verifyMethod.dataSource) || null,
    requirementsPath: reqPath,
    planPath: planFilePath,
    outputTokens: (typeof budget !== 'undefined' && budget) ? budget.spent() : undefined,
  }
}

// The plan reaches the build agents one of two ways. A caller that passed the WHOLE plan gets it
// inlined, as before. The skill passes a manifest instead — step titles and files — and the agents
// read the full plan from its file: the main session no longer has to write a 30-75K plan back out as
// arguments, which was slow, and failed outright whenever the call had to be sent twice.
const planInline = plan.steps.every((s) => typeof s.intent === 'string')
if (!planInline && !planFilePath) {
  throw new Error('feature-loop: approved.plan holds step titles only, so args.runDir must name the folder that holds plan.json')
}

// ── Batches: one call builds one slice of the plan ──────────────────────────
// A large plan built in one pass gives the user one very large change to review, at the end, when
// every later step already depends on the earliest one. So the Architect proposes batches, the user
// approves the split at the plan gate, and the skill makes one call per batch: each is built,
// verified and committed on its own, and the user reviews it while the next one is being built.
// Step numbers stay the plan's own, so a comment on "step 4" means the same thing in every batch.
const batch = (input.batch && Array.isArray(input.batch.steps) && input.batch.steps.length) ? input.batch : null
if (batch) {
  const bad = batch.steps.filter((n) => !Number.isInteger(n) || n < 1 || n > plan.steps.length)
  if (bad.length) {
    throw new Error(`feature-loop: args.batch names step(s) ${bad.join(', ')}, but the plan has steps 1 to ${plan.steps.length}`)
  }
}
const inBatch = (i) => !batch || batch.steps.includes(i + 1)
const batchSteps = plan.steps.filter((_, i) => inBatch(i))
const lastBatch = !batch || batch.index >= batch.count
const batchName = batch ? `batch ${batch.index} of ${batch.count}${batch.title ? ` ("${batch.title}")` : ``}` : ``
const batchRule = !batch ? `` :
  `\n\nThis call builds ${batchName}: ONLY the steps listed above. Steps in an earlier batch are already ` +
  `built and committed — build on them, do not redo them. Steps not listed belong to a later batch: do ` +
  `not start them, and leave the tree working without them.`
// Review comments are the user's words. `revisions` rework what is already built; `forward` carries a
// comment on an earlier batch into the work still to come.
const rework = Array.isArray(input.revisions) && input.revisions.length > 0
const forward = Array.isArray(input.forward) ? input.forward.filter(Boolean) : []
const forwardBlock = !forward.length ? `` :
  `\n\nThe user reviewed an earlier batch and asked for these changes in the work still to come. Where ` +
  `one differs from the plan, the user's comment wins — and you record it as a \`deviation\` on the ` +
  `change it shapes:\n${forward.map((f) => `- ${f}`).join('\n')}`
const base = typeof input.base === 'string' && input.base ? input.base : null
const baseNote = base ? ` This work started from ${base}: \`git diff ${base}\` shows exactly what it changed.` : ``

const planBlock = `Plan summary: ${plan.summary}\n\nSteps${batch ? ` in this batch` : ``}:\n` + plan.steps.map((s, i) => !inBatch(i) ? null : planInline
  ? `${i + 1}. ${s.title}\n   intent: ${s.intent}\n   files: ${(s.files || []).join(', ')}\n   guidance: ${(s.guidance || []).join(' | ') || '—'}\n` +
    `   reuse: ${(s.reuse || []).join(' | ') || '—'}\n   acceptance: ${(s.acceptance || []).join('; ')}`
  : `${i + 1}. ${s.title}\n   files: ${(s.files || []).join(', ')}`
).filter(Boolean).join('\n') + batchRule + (planInline ? `` :
  `\n\nThe full plan — every step's intent, guidance, reuse and acceptance — is the JSON file ` +
  `${planFilePath}. Read that exact file before you start, and work from it.`)
// Agents used to go hunting for a plan file that did not exist. Now there may be exactly one.
const PLAN_FILE_RULE = planInline
  ? `Do NOT go looking for a plan file on disk; there isn't one.`
  : `The plan file named below is the only one. Do NOT go looking for any other plan file.`

// ── Setup: user-added reviewers (default is the one combined reviewer) ──────
// The skill normally passes this in args; only spawn an agent to read one small JSON file if it didn't.
let extraReviewers = Array.isArray(input.userReviewers) ? input.userReviewers : null
if (!extraReviewers) {
  const loadedRoster = (await agent(
    `Read ${playbookDir}/rosters/reviewers.user.json if it exists and return its array as {reviewers:[...]} ` +
    `(each {name, agentType, model}); if absent or empty return {reviewers:[]}. Read only — modify nothing.`,
    { label: 'roster', phase: 'Plan', agentType: 'general-purpose', model: 'sonnet', schema: {
      type: 'object', additionalProperties: false, required: ['reviewers'],
      properties: { reviewers: { type: 'array', items: { type: 'object', additionalProperties: true,
        required: ['name', 'agentType', 'model'],
        properties: { name: { type: 'string' }, agentType: { type: 'string' }, model: { type: 'string' } } } } },
    } }
  )) || (noAnswer('roster'), { reviewers: [] })
  extraReviewers = loadedRoster.reviewers || []
}
const reviewPanel = [
  { name: 'reviewer', agentType: 'masterdevs:reviewer', model: 'opus' },
  ...extraReviewers,
]

// ── The loop: Implement → Refactor → (Verify ∥ Review) → Iterate ────────────
let changedFiles = []
let revisions = rework ? input.revisions : []   // critical/high fixes (or the user's review comments) fed into Implement
const polish = []                  // medium/low revisions, batched for one closing pass
const deferred = []                // recorded, not addressed
const conflicts = []               // clash with requirements/plan → user decides
const punted = []                  // small things agents noticed and moved past — never interrupts
const escalations = []             // the code surprised us — surfaced at the end, or stops the run

// Drain both channels off any agent result. Deliberately NOT fed to the reviewers: telling a reviewer
// "the engineer already knows about X" biases it away from reporting X. If a reviewer independently
// flags something that was punted, that's free signal the punt was wrong.
const collect = (r) => {
  if (!r) return r
  if (r.punted) punted.push(...r.punted)
  if (r.escalations) escalations.push(...r.escalations)
  return r
}
// The change review the user reads is assembled here, from what each engineer reported about its own
// work. A test reported twice keeps its latest entry.
const changeLog = []
const testLog = []
const record = (r) => {
  if (!r) return r
  changeLog.push(...(r.changes || []))
  for (const t of (r.tests || [])) {
    const at = testLog.findIndex((x) => x.file === t.file && x.name === t.name)
    if (at >= 0) testLog[at] = t; else testLog.push(t)
  }
  return r
}
// The standard for the record is in engineer.md; the schema makes every field a required answer.
const CHANGE_RECORD_RULE =
  `\n\nReturn the change record your instructions describe — the user reviews this work from it, not ` +
  `from the diff: \`changes\`, one entry per purpose with its reason and any departure from the plan, ` +
  `and \`tests\`, each with what it protects and your estimate of its value.`
const hygienePath = (runDir && input.pluginRoot)
  ? `${runDir}/hygiene${batch ? `-b${batch.index}` : ``}.json` : null
const refactorsApplied = []
let hygiene = { ran: [], fixed: [], remaining: [] }
let lastResults = []               // the newest per-criterion verdicts
let notYet = []                    // criteria a later batch satisfies
let growthChecks = []              // measured growth against the design contract's statements
// The first pass over new work, as opposed to a pass that applies revisions to work already built.
const firstBuild = () => iteration === 1 && !rework
let iteration = 0
let lastFindings = []
let verifyPassed = false
let verifyGap = false             // a Verify got no answer, so no later one may assume the code verified clean
let verifyNeedsApproval = []
let suiteGreen = null              // worktree fingerprint the full suite last passed on (see SUITE_GATE_RULE)
let impossibleCriteria = []   // criteria correct code can never satisfy — the target itself is wrong
let environmentIssues = []    // the environment failed, not the code — no fix agent can help
let ranLive = false           // some Verify exercised the running feature itself, not only its tests
// A batch that is not the last one builds part of a feature, and part of a feature often cannot be
// exercised live. The live check is owed once, by the batch that completes the plan.
const liveRequired = liveMode(research) === 'required' && lastBatch
let reviewStale = false            // Verify applied fixes after Review read the tree
// Rationale breadcrumb threaded forward so each fresh agent inherits the prior agent's key decisions
// (its intent) WITHOUT inheriting its whole context — continuity of intent, not of tokens.
let carryNotes = ''
const notesBlock = () => carryNotes ? `\n\nPrior agent's notes/rationale (why earlier choices were made — respect them):\n${carryNotes}` : ''

// ── Prepare the live check BEFORE the build ─────────────────────────────────
// The user approved the list of what the live check needs at the plan gate. Whatever the run can
// create is created now, so a piece that cannot be arranged is known before the build is spent — not
// discovered by Verify at the end, when the only thing left to report is "could not prove it".
// A failure here never stops the run: the build is still worth having, and the result says plainly
// that it was not proven.
const liveNeeds = (research.verifyMethod && research.verifyMethod.needs) || []
const toPrepare = liveNeeds.filter((n) => n.status === 'prepare')
let liveCheckPrep = null
if (liveRequired && toPrepare.length) {
  phase('Implement')
  liveCheckPrep = await agent(
    `Prepare what the live check of a feature needs, BEFORE the feature is built, so a missing piece is ` +
    `found now and not after the build. The user approved this list. Do NOT build, edit or review any ` +
    `part of the feature, and do not change the worktree.\n\n` +
    `Needs to prepare:\n${toPrepare.map((n) => `- [${n.kind}] ${n.what} — ${n.how}`).join('\n')}\n\n` +
    `For each one: do what it says, then CONFIRM it is in place — run the query, call the health ` +
    `endpoint, log in. Report it under \`prepared\` with what now exists and how to reach it, or under ` +
    `\`failed\` with the reason. Never guess, and never substitute something else for a need you could ` +
    `not prepare.\n\n` +
    `The local app and database are the user's live workspace. Existing data, accounts and credentials ` +
    `are read-only: create new, clearly-labeled throwaway records only, and never change a password or ` +
    `take over an account. A need that could only be met by altering existing state goes in \`failed\`.` +
    (repoNotesPath ? `\n\nRead ${repoNotesPath} first (it may be absent): it records how to reach this ` +
      `repository's app and database.` : ``) +
    (verifyLogPath ? ` Append what you prepared to ${verifyLogPath}, so verification uses it instead of ` +
      `creating it again.` : ``) + CONTEXT_DISCIPLINE,
    { label: 'prepare-live-check', phase: 'Implement', agentType: 'general-purpose', model: 'sonnet', schema: PREPARE_SCHEMA }
  )
  if (!liveCheckPrep) noAnswer('prepare-live-check')
  else log(`live check: ${liveCheckPrep.prepared.length} need(s) prepared, ${liveCheckPrep.failed.length} could not be`)
}
// What Verify is told about the needs: which are in place, and which are not — so it reports the
// criteria that depend on a missing one as unproven instead of quietly proving them some other way.
const unmetNeeds = [
  ...liveNeeds.filter((n) => n.status === 'missing').map((n) => `${n.what} — missing: ${n.how}`),
  ...((liveCheckPrep && liveCheckPrep.failed) || []).map((f) => `${f.what} — could not be prepared: ${f.why}`),
]
const liveNeedsBlock =
  ((liveCheckPrep && liveCheckPrep.prepared.length)
    ? `Already prepared for the live check (use these; do not create them again):\n` +
      liveCheckPrep.prepared.map((x) => `- ${x.what} — ${x.how}`).join('\n') + `\n\n`
    : ``) +
  (unmetNeeds.length
    ? `NOT available for the live check:\n${unmetNeeds.map((u) => `- ${u}`).join('\n')}\n` +
      `A criterion that depends on one of these is NOT proven: report it as not passed, with that reason. ` +
      `Do not prove it against some other data or service instead.\n\n`
    : ``)

while (iteration < MAX_ITERATIONS) {
  iteration++

  // ── Implement ──
  phase('Implement')
  const implPrompt = firstBuild()
    ? `Implement this plan in the CURRENT worktree, step by step, in one pass. Follow the plan's guidance exactly; ` +
      `write tests alongside the code. If a step's plan is wrong (file not shaped as ` +
      `described, pattern doesn't fit), set status="blocked" and explain — do NOT silently redesign.\n\n` +
      `Each step carries a \`reuse\` line naming what already exists for this job. Honor it: extend or call ` +
      `those rather than writing a second copy. If one turns out not to fit, say so in \`notes\` — that is a ` +
      `real finding about the plan, not a licence to duplicate quietly.\n\n` +
      // CRAFT_RULE is deliberately NOT repeated here: this call runs as `masterdevs:engineer`, whose
      // definition states the same three standards in more depth. It stays in the Plan prompt because
      // the Architect has no equivalent section.
      `Requirements:\n${research.requirements}\n\n` + designBlock() + planBlock + forwardBlock
    : `Apply ONLY these approved revisions to the existing implementation in the current worktree, then report ` +
      `changed files. Keep tests green. Stay in scope.` +
      (rework && iteration === 1 ? ` They are the user's comments from reviewing this work: do what each ` +
        `asks, and where one cannot be done as written, say so in \`notes\` — do not reinterpret it.` : ``) +
      `\n\nRevisions:\n${revisions.map((r) => `- ${r}`).join('\n')}\n\n` +
      `(Plan context)\n${planBlock}` + notesBlock()
  // No CONTEXT_DISCIPLINE here — engineer.md opens with the same rule. It stays on the general-purpose
  // calls (Research, Verify, the checks), which have no agent definition to carry it.
  const implFull = implPrompt + CHANGE_RECORD_RULE + TEST_SCOPE_RULE + CHANNELS + (firstBuild()
    ? progressRule(`implement:${iteration}`, 'step', batchSteps.map((st) => st.title))
    : progressRule(`implement:${iteration}`, 'fix', revisions))
  const impl = record(collect(await agent(implFull, {
    label: `implement:${iteration}`, phase: 'Implement',
    agentType: 'masterdevs:engineer', model: 'opus', schema: IMPLEMENT_SCHEMA,
  })))
  if (!impl) {
    noAnswer(`implement:${iteration}`)
    return stopNoAnswer(`implement:${iteration}`, { iteration, changedFiles, escalations, punted })
  }
  if (impl.status === 'blocked') {
    return { outcome: 'blocked', iteration, notes: impl.notes, escalations, punted, changedFiles,
      batch: batch ? { index: batch.index, count: batch.count, title: batch.title || '' } : null,
      changes: changeLog, tests: testLog,   // what landed before the dead end is still reviewable
      requirementsPath: reqPath, planPath: planFilePath }
  }
  changedFiles = merge(changedFiles, impl.changedFiles)
  if (impl.notes) carryNotes = impl.notes

  // ── Refactor ──
  phase('Refactor')
  const refactor = collect(await agent(
    // Your instructions already define the three standards (branching, cold readability, reuse). What
    // this prompt adds is what is specific to a refactor pass over a diff that was just written.
    `Improve what the implementation just landed, against the three standards in your instructions — ` +
    `branching, cold readability, and reuse. Apply only SAFE, behavior-preserving refactors; keep tests ` +
    `green. Stage any recurring pattern as a candidate (never a promoted lane).\n\n` +
    `Two things are specific to this pass:\n\n` +
    `**Hunt duplication across the WHOLE codebase, not just this feature.** A duplicate you only look ` +
    `for inside the changed files is one you will never find; the copy that matters is almost always in ` +
    `a module this feature never touched. For each non-trivial helper, type, or block just introduced, ` +
    `grep the repository for the same shape — by distinctive identifier, by the constant it turns on, ` +
    `by the signature. Keep it targeted: a handful of greps, not a tour of the repository.\n\n` +
    `**Read anywhere; edit narrowly.**\n` +
    `  - Existing thing is reusable as-is → call it, delete the new copy.\n` +
    `  - Needs a small behavior-preserving widening and is test-covered → do it, and run its tests too.\n` +
    `  - Needs real surgery in a module this feature does not own → do NOT start. Record it in ` +
    `\`punted\` and add a line to ${playbookDir}/refactor-backlog.md naming both sites, so the Architect ` +
    `pulls it in on a future run that already touches that file.\n\n` +
    `Report what you changed in \`applied\`, one line each, naming the standard it served. Finding ` +
    `nothing worth doing is a valid answer — say so rather than inventing churn.\n\n` +
    // Lint, format, types and complexity are the repository's own tools' job, not an agent's opinion:
    // a tool is fast, repeatable, and already configured the way this repository wants.
    (input.pluginRoot
      ? `**Then run the repository's own tools — last, after your refactors.** From the worktree root:\n` +
        `  node ${input.pluginRoot}/scripts/hygiene.mjs --fix --json` + (base ? ` --base ${base}` : ``) +
        (hygienePath ? ` --out ${hygienePath}` : ``) + `\n` +
        `It runs this repository's configured lint, format, type and complexity tools on the changed ` +
        `files, applies only those tools' own safe fixes, and measures the changed functions. Report in ` +
        `\`hygiene\`: the tools that \`ran\`, what their fixes changed (\`fixed\`), and what they still ` +
        `report (\`remaining\`). Clear a remaining finding only when the fix cannot change behavior. NEVER ` +
        `weaken, skip or delete a test to make a tool pass, and never restyle code no tool complained ` +
        `about. If the script reports that no tools are configured, leave the three lists empty.\n\n`
      : `Return \`hygiene\` with three empty lists: no tool run was requested.\n\n`) +
    `The plan below is your EDITING scope — it is not a limit on where you may look. ${PLAN_FILE_RULE}` +
    `\n\n${planBlock}\n\nChanged files: ${changedFiles.join(', ')}\n${playbookNote}` + TEST_SCOPE_RULE + CHANNELS,
    { label: `refactor:${iteration}`, phase: 'Refactor', agentType: 'masterdevs:engineer', model: 'sonnet', schema: REFACTOR_SCHEMA }
  ))
  if (!refactor) noAnswer(`refactor:${iteration}`)
  if (refactor) {
    changedFiles = merge(changedFiles, refactor.changedFiles)
    if (refactor.notes) carryNotes = refactor.notes
    refactorsApplied.push(...(refactor.applied || []))
    if (refactor.hygiene) hygiene = { ran: merge(hygiene.ran, refactor.hygiene.ran),
      fixed: merge(hygiene.fixed, refactor.hygiene.fixed), remaining: refactor.hygiene.remaining || [] }
  }

  // ── Verify ∥ Review ────────────────────────────────────────────────────
  // Both only READ the tree, so they overlap (~12 min/iteration saved). This is only safe because both are
  // told, and their agent definitions enforce, that they must not edit files or run git stash/checkout/reset.
  // Verify's FIXES are hoisted out below and run serially, after Review has finished reading.
  phase('Verify')
  const readOnlyRule =
    `\n\nSTRICT read-only: a reviewer is reading this same worktree concurrently. Do NOT edit, create, or delete ` +
    `any file, and do NOT run \`git stash\`/\`checkout\`/\`reset\`/\`clean\` or anything else that mutates the tree. ` +
    `You need no baseline comparison — judge the code as it stands. Report problems; someone else fixes them. ` +
    `One exception: the run log and repo notes named above live OUTSIDE the worktree — updating them is required.`
  const fullVerify = firstBuild() || verifyGap
  const verifyScope = fullVerify
    ? `Run the test suite, then exercise it LIVE per the verify method (boot the app, hit endpoints, run integration).`
    : `This code verified clean in an earlier round; only these revisions have landed since:\n` +
      `${revisions.map((r) => `- ${r}`).join('\n')}\n` +
      `So: run the full test suite ONCE as your regression net (do not re-run it repeatedly), and re-exercise LIVE ` +
      `ONLY the success criteria whose behavior those revisions could have changed. Mark the rest as previously ` +
      `passing rather than re-proving them.`

  // A re-verify after a fix is NOT a fresh verification, and saying so is worth real money: measured
  // across runs, re-verifies cost MORE than first passes (143K vs 114K) because they inherited the
  // first-pass scope and redid the whole job. The fix agent touched a named set of failures; only those
  // need live re-proving, plus one suite run as the regression net.
  const fixScope = (fixed) =>
    `A fix agent has just addressed these specific failures:\n${fixed.map((f) => `- ${f}`).join('\n')}\n` +
    `Everything else in this feature verified in the pass immediately before that fix — the log records how. ` +
    `So: run the test suite ONCE as your regression net, and re-exercise LIVE ONLY the criteria above. ` +
    `Carry the rest forward from the log as already-passing rather than re-proving them; re-proving a ` +
    `criterion nothing has touched is the most common way this phase wastes its budget.`

  const verifyPrompt = (attempt, fixed) =>
    `Exercise the implementation against the success criteria and report pass/fail per criterion. ` +
    `${attempt > 0 && fixed && fixed.length ? fixScope(fixed) : verifyScope} ` +
    `Do NOT run any risky/destructive step; list those under needsApprovalFor instead.` +
    SHARED_STATE_RULE + `\n` + verifyMemory + SUITE_GATE_RULE + `\n` +
    `Success criteria:\n${JSON.stringify(research.successCriteria, null, 2)}\n\n` +
    `Verify method:\n${JSON.stringify(research.verifyMethod, null, 2)}\n\n` +
    liveNeedsBlock +
    (lastBatch ? `` :
      `This is ${batchName}: only part of the feature is built. A criterion that only a LATER batch can ` +
      `satisfy goes in \`notYet\` with the reason — not in \`failures\`, and it does not make \`passed\` ` +
      `false. Judge \`passed\` on the full suite, this batch's own acceptance, and every criterion the ` +
      `batch can already reach. Steps in this batch: ${batchSteps.map((st) => st.title).join('; ')}.\n\n`) +
    (hasDesign() && attempt === 0 && fullVerify ?
      `The approved design contract (${designPath}) states under \`growth\` how each workflow's time ` +
      `should grow with its data. Where this environment allows it, measure each one at two clearly ` +
      `different data volumes and report under \`growth\` what you measured and whether the statement ` +
      `\`holds\`. One that cannot be measured here is reported as not measured, with the reason — that is ` +
      `not a failure. One that grows faster than stated IS a failure.\n\n` : ``) +
    `Changed files: ${changedFiles.join(', ')}\n` +
    `\`ranLive\` is true only when this pass exercised the running feature itself — the app, the endpoint, ` +
    `the job. Tests alone are not a live check` +
    (liveRequired ? `, and a run with no live check is reported as "not proven".\n` : `.\n`) +
    ENVIRONMENT_RULE +
    `Return concrete \`failures\` (the exact failing behaviors) so they can be fixed.\n` +
    `Separate out any criterion the code CANNOT satisfy into \`impossible\` — where the target itself is ` +
    `wrong, not the code: a stated number that is the pre-fix value, or a criterion that contradicts ` +
    `another. Judge that by what the criterion asks for, NOT by how many attempts have failed. Putting ` +
    `one in \`failures\` sends an engineer to chase it; putting it in \`impossible\` ends the round and ` +
    `asks the user, which is the only thing that can resolve a wrong target.` +
    (attempt === 0 ? readOnlyRule : ``) + CONTEXT_DISCIPLINE

  const reviewScope = firstBuild()
    ? `Changed files: ${changedFiles.join(', ')}.${baseNote}`
    : `An earlier round already reviewed this feature. Review ONLY what changed since then — these revisions:\n` +
      `${revisions.map((r) => `- ${r}`).join('\n')}\n` +
      `Use \`git diff\` to find them. Do not re-review code you are not shown to have changed.`
  const reviewTask = (r) => async () => {
    const out = await agent(
      `Review ONLY the new/changed code for this feature — security, performance, design/modularity, and ` +
      `correctness. ${reviewScope}\n` +
      `Requirements (context — and the vocabulary to write \`soWhat\` in):\n${research.requirements}\n` +
      (hasDesign() ? `The user approved a design contract for this feature: ${designPath}. Code that ` +
        `builds a different shape, flow or component state than the contract says is a finding.\n` : ``) +
      // The tool has already measured every changed function, so the reviewer's reading time goes to
      // the ones the numbers point at plus a sample — not to all of them, and not to none.
      (hygienePath ? `For the design and readability lens only: the changed functions have already been ` +
        `measured, in ${hygienePath} (it may be absent — then read everything). Read in depth the ` +
        `functions it lists under \`review.over\` and \`review.sample\`, and do not spend that lens on ` +
        `the rest. Security, performance and correctness still cover the whole change.\n` : ``) +
      `Adversarial stance: report only defects that survive scrutiny. Stage any recurring-miss lesson to ` +
      `${playbookDir}/lessons/<lens>.candidates.md (never a promoted lane). Return findings.\n\n` +
      SO_WHAT_RULE + readOnlyRule,
      { label: `review:${r.name}:${iteration}`, phase: 'Review', agentType: r.agentType, model: r.model, schema: FINDINGS_SCHEMA }
    )
    if (!out) { noAnswer(`review:${r.name}:${iteration}`); return [] }
    return out.findings || []
  }

  const concurrent = await parallel([
    () => agent(verifyPrompt(0), {
      label: `verify:${iteration}.0`, phase: 'Verify', agentType: 'general-purpose', model: 'sonnet', schema: VERIFY_SCHEMA }),
    ...reviewPanel.map(reviewTask),
  ])
  let verify = concurrent[0]
  if (verify && fullVerify) { verifyAnswered(); verifyGap = false }
  if (!verify) { noAnswer(`verify:${iteration}.0`); verifyGap = true }
  lastFindings = concurrent.slice(1).flatMap((f) => f || [])
  verifyNeedsApproval = (verify && verify.needsApprovalFor) || []
  if (verify && verify.ranLive) ranLive = true
  if (verify && (verify.growth || []).length) growthChecks = verify.growth

  // ── Verify's fix loop (serial — this one mutates, so it waits for Review) ──
  let vAttempt = 0
  // An impossible criterion is not fixable by definition, so no fix agent runs against one. This guard
  // is what turns "five verification passes and three repair attempts against an unreachable number"
  // into one pass and a question.
  // The same holds for a broken environment: the code is not what failed.
  while (verify && !verify.passed && !(verify.impossible || []).length && !(verify.environment || []).length
    && vAttempt < MAX_VERIFY_FIX) {
    vAttempt++
    reviewStale = true
    const justFixed = verify.failures || []
    log(`verify fix ${vAttempt}/${MAX_VERIFY_FIX} (${justFixed.length} failing)`)
    const fix = record(collect(await agent(
      `Verification failed. Fix ONLY these failing behaviors in the current worktree, then report changed files. ` +
      `A fresh verification (which owns the full-suite gate) runs right after you return.\n\n` +
      `Failures:\n${verify.failures.map((f) => `- ${f}`).join('\n')}\n\n${planBlock}` + notesBlock() + CHANGE_RECORD_RULE + TEST_SCOPE_RULE + CHANNELS +
      progressRule(`implement:${iteration}.fix${vAttempt}`, 'fix', verify.failures || []),
      { label: `implement:${iteration}.fix${vAttempt}`, phase: 'Verify', agentType: 'masterdevs:engineer', model: 'opus', schema: IMPLEMENT_SCHEMA }
    )))
    if (!fix) { noAnswer(`implement:${iteration}.fix${vAttempt}`); break }
    if (fix.status === 'blocked') break
    changedFiles = merge(changedFiles, fix.changedFiles)
    if (fix.notes) carryNotes = fix.notes
    verify = await agent(verifyPrompt(vAttempt, justFixed), {
      label: `verify:${iteration}.${vAttempt}`, phase: 'Verify', agentType: 'general-purpose', model: 'sonnet', schema: VERIFY_SCHEMA })
    if (!verify) { noAnswer(`verify:${iteration}.${vAttempt}`); verifyGap = true }
    verifyNeedsApproval = (verify && verify.needsApprovalFor) || []
    if (verify && verify.ranLive) ranLive = true
  }
  verifyPassed = !!(verify && verify.passed)
  if (verify) { lastResults = verify.results || []; notYet = verify.notYet || [] }
  if (verify && (verify.environment || []).length) {
    environmentIssues = verify.environment
    verifyPassed = false   // nothing was proven on an environment that could not run the check
    log(`${verify.environment.length} environment problem(s) stopped verification — no fix agent can help; stopping for the user`)
  } else if (verify) {
    environmentIssues = []   // a later pass that ran clean supersedes an earlier outage
  }
  // suiteFingerprint is only returned when the SUITE passed — a fact about the tree that stands even
  // when a live criterion failed. Staleness is harmless: consumers compare it to the current tree.
  if (verify && verify.suiteFingerprint) suiteGreen = verify.suiteFingerprint
  if (verify && (verify.impossible || []).length) {
    impossibleCriteria = merge(impossibleCriteria, verify.impossible.map((i) => `${i.criterion}: ${i.why}`))
    log(`${verify.impossible.length} criterion/criteria cannot be satisfied as written — stopping for the user`)
  }

  // ── Iterate (decide; partition findings) ──
  phase('Iterate')
  const iter = await agent(
    `Decide whether to run the loop again. You are given this round's review findings plus verify status.\n\n` +
    `Findings:\n${JSON.stringify(lastFindings, null, 2)}\n\n` +
    `Verify passed: ${verify ? verifyPassed : 'unknown — verification got no answer, which is not a failure'}. ` +
    `Iteration ${iteration}/${MAX_ITERATIONS}.\n` +
    `Requirements + plan (to judge conflicts):\n${research.requirements}\n${plan.summary}\n\n` +
    `Partition the findings into FOUR buckets:\n` +
    `- \`mustFix\` — revisions that come from a critical/high finding or a verify failure. ONLY these justify ` +
    `another full round; be strict, and leave this empty if nothing rises to that bar.\n` +
    `- \`polish\` — in-scope medium/low revisions worth making but NOT worth another review round. They are ` +
    `batched and applied once at the end without re-review, so each must be safe to apply unsupervised. ` +
    `Write each one so it reads as a fix to the FEATURE, not to a line of code — the user sees these.\n` +
    `- \`conflicts\` — anything that clashes with the requirements or plan. The USER decides these; do not action ` +
    `them. Surfacing one stops the loop, so only put a genuine requirement/plan clash here.\n` +
    `- \`deferred\` — not worth addressing at all, with a reason.\n` +
    `decision="continue" only if \`mustFix\` is non-empty or verify failed, AND iterations remain; else "stop".\n\n` +
    `The findings you are given were written by a reviewer reading code; the user reading your output was ` +
    `not. Carry each finding's \`soWhat\` forward rather than its \`summary\`, and phrase every item in the ` +
    `requirements' vocabulary.\n${SO_WHAT_RULE}`,
    { label: `iterate:${iteration}`, phase: 'Iterate', agentType: 'general-purpose', model: 'sonnet', schema: ITERATE_SCHEMA }
  )
  if (!iter) { noAnswer(`iterate:${iteration}`); break }
  deferred.push(...(iter.deferred || []))
  conflicts.push(...(iter.conflicts || []))
  polish.push(...(iter.polish || []))
  revisions = iter.mustFix || []
  const hasBlocking = lastFindings.some((f) => BLOCKING.has(f.severity))

  // A plan-conflict is the user's call — stop rather than spend another round around an open question.
  if (conflicts.length) { log(`${conflicts.length} plan-conflict(s) — stopping for the user`); break }
  // So is an unreachable target. Another round cannot make correct code produce a wrong number.
  if (impossibleCriteria.length) break
  // And a broken environment: another round would only fail the same way against the same outage.
  if (environmentIssues.length) break
  // The script, not the agent, decides what earns another round: the agent can vote to stop, never to prolong.
  if (iter.decision !== 'continue') break
  if (!revisions.length && !hasBlocking && verifyPassed) break
  // A Verify that got no answer is not a failure to fix: with nothing else to fix, another round would
  // only re-run every agent to ask the same question of a model that is not answering.
  if (!verify && !revisions.length && !hasBlocking) break
}

// ── Polish: the batched medium/low revisions, applied once ──────────────────
// This replaces the extra full round those nits used to buy. They are applied by one cheap engineer and
// covered by a regression check — but deliberately NOT re-reviewed, because re-reviewing nit fixes is what
// produced a fresh crop of findings every round instead of a converging one.
// Skipped on an unreachable target for the same reason as a conflict: the requirements are going back to
// the user, so this code is likely to move again. Polish costs a real agent (~150-250K tokens observed).
let polishApplied = []
let polishTouchedTree = false      // a polish agent that edited and THEN blocked still dirties the tree
if (polish.length && !conflicts.length && !impossibleCriteria.length && !environmentIssues.length) {
  phase('Polish')
  const pol = record(collect(await agent(
    `Apply ONLY these low-risk revisions to the existing implementation in the current worktree, then report ` +
    `changed files. They are advisory (medium/low severity) cleanups, already judged safe to apply unsupervised. ` +
    `Keep the tests you touch green, stay strictly in scope, and skip any revision that turns out to need a design ` +
    `change — list those in \`notes\` instead of forcing them. A regression net (which owns the full-suite gate) ` +
    `runs right after you return.\n\n` +
    `Revisions:\n${polish.map((r) => `- ${r}`).join('\n')}\n\n(Plan context)\n${planBlock}` + notesBlock() + CHANGE_RECORD_RULE + TEST_SCOPE_RULE + CHANNELS,
    { label: 'polish', phase: 'Polish', agentType: 'masterdevs:engineer', model: 'sonnet', schema: IMPLEMENT_SCHEMA }
  )))
  if (!pol) noAnswer('polish')
  if (pol) {
    polishTouchedTree = (pol.changedFiles || []).length > 0
    changedFiles = merge(changedFiles, pol.changedFiles)
    if (pol.status !== 'blocked') {
      polishApplied = polish
      if (pol.notes) carryNotes = pol.notes
    }
  }
}

// Final regression net over anything that landed after the last suite gate. Only polish edits can land
// there: the verify fix loop always ENDS with a fresh verify — its own suite run — after the last fix,
// so `reviewStale` alone means the tree is unchanged since a green gate, and re-running the suite on an
// unchanged tree was pure waste (this pass measured 19 minutes on average). Skipped when verification is
// already red — there's nothing to protect, and the user is getting it back anyway.
if (verifyPassed && (polishApplied.length || polishTouchedTree)) {
  phase('Polish')
  const finalVerify = await agent(
    `Confirm nothing regressed. Run the test suite ONCE and re-check only the success criteria that the changes ` +
    `below could plausibly affect — do not re-prove the rest, and do not run risky/destructive steps.` +
    SHARED_STATE_RULE + `\n` + verifyMemory + SUITE_GATE_RULE + `\n` +
    `This is a regression net, not a fresh verification: it has run at 19 minutes on average, longer than the ` +
    `first full pass it is supposed to be a cheap follow-up to. If the changes below are low-risk cleanups, the ` +
    `suite alone is the answer.\n\n` +
    `Changes since the last full verification:\n` +
    `${(polishApplied.length ? polishApplied : ['partial polish edits — the polish agent blocked midway']).map((r) => `- ${r}`).join('\n')}\n\n` +
    `Success criteria:\n${JSON.stringify(research.successCriteria, null, 2)}\n\n` +
    `Changed files: ${changedFiles.join(', ')}` + CONTEXT_DISCIPLINE,
    { label: 'verify:final', phase: 'Polish', agentType: 'general-purpose', model: 'sonnet', schema: VERIFY_SCHEMA }
  )
  if (!finalVerify) noAnswer('verify:final')
  if (finalVerify) {
    verifyPassed = !!finalVerify.passed
    // The regression net re-judges only some criteria; its verdicts replace the older ones by name.
    const rechecked = new Set((finalVerify.results || []).map((x) => x.name))
    lastResults = [...lastResults.filter((x) => !rechecked.has(x.name)), ...(finalVerify.results || [])]
    verifyNeedsApproval = finalVerify.needsApprovalFor || verifyNeedsApproval
    if (finalVerify.suiteFingerprint) suiteGreen = finalVerify.suiteFingerprint
  }
}

// Verify's fix agents edit real failing behavior, so those edits must not ship unreviewed. Scoped to that
// diff only — a rare path, and far cheaper than the full extra round it replaces. (Polish edits are NOT
// worth an opus review on their own; they only get covered here because this pass is already running.)
if (reviewStale && verifyPassed && !conflicts.length) {
  phase('Polish')
  const staleReview = await agent(
    `A reviewer already reviewed this feature, then more changes landed: fixes for failing verifications` +
    `${polishApplied.length ? `, plus a batch of low-risk polish edits` : ``}. Review ONLY what changed after ` +
    `that review — use \`git diff\` to isolate it — across security, performance, design, and correctness. Do ` +
    `not re-review the rest of the feature. Return findings.\n\n` +
    `Requirements (context):\n${research.requirements}`,
    { label: 'review:post-fix', phase: 'Polish', agentType: 'masterdevs:reviewer', model: 'opus', schema: FINDINGS_SCHEMA }
  )
  if (!staleReview) noAnswer('review:post-fix')
  if (staleReview && staleReview.findings) lastFindings = [...lastFindings, ...staleReview.findings]
}

const unresolvedBlocking = lastFindings.filter((f) => BLOCKING.has(f.severity))
// An escalation is something an agent hit, resolved defensibly, and kept going past — it is report
// content, not a verdict. Counting it here made `passed` nearly unreachable: across 22 real runs only
// 2 landed clean, and 10 of the 15 `needs-attention` results had no conflict and no failure behind
// them, just escalations. That mislabels a successful run as one needing you, which is the exact cost
// this design exists to avoid. A genuine dead end returns `blocked` long before reaching this line.
// `passed` means proven. Tests that pass with no live check behind them — where one was required —
// are `not-proven`: a real, shippable-looking state that used to be reported as `passed`, and was the
// most common way a finished run turned out to have proven nothing.
const liveProven = !liveRequired || ranLive
const clean = verifyPassed && unresolvedBlocking.length === 0 && conflicts.length === 0
  && impossibleCriteria.length === 0 && environmentIssues.length === 0 && agentFailures.length === 0

// ── Commit a verified batch ─────────────────────────────────────────────────
// Only on request, and only when the work is clean: the next batch builds on this commit, so a batch
// that still needs the user is left uncommitted for them to look at. Always a NEW commit — a rework
// of a reviewed batch lands on top of it, so the review history stays readable.
let commit = null
if (input.commit && clean) {
  phase('Polish')
  commit = await agent(
    `Commit this finished, verified work in the current worktree as ONE new commit.\n\n` +
    `Stage exactly the files this work changed — check \`git status\` against this list, and stage ` +
    `nothing else:\n${changedFiles.map((f) => `- ${f}`).join('\n')}\n\n` +
    `Write the message the way this repository writes them: read its contribution rules and the recent ` +
    `\`git log\` first. The subject says in plain words what the user gets; the body lists the purposes ` +
    `below, one line each.\n` +
    (batch ? `This is ${batchName} of a larger feature.\n` : ``) +
    `Purposes:\n${changeLog.map((c) => `- ${c.purpose}`).join('\n') || `- ${plan.summary}`}\n\n` +
    `Do NOT amend, rebase, push, or skip hooks. If a commit hook fails or there is nothing to commit, ` +
    `make no commit: return an empty \`sha\` and say why in \`problem\`. Otherwise return the new ` +
    `commit's \`sha\` and \`message\`, with \`problem\` empty.`,
    { label: 'commit', phase: 'Polish', agentType: 'general-purpose', model: 'sonnet', schema: COMMIT_SCHEMA }
  )
  if (!commit) noAnswer('commit')
  else if (!commit.sha) log(`the batch was not committed: ${commit.problem}`)
}

return {
  outcome: !clean ? 'needs-attention' : (liveProven ? 'passed' : 'not-proven'),
  iterations: iteration,
  batch: batch ? { index: batch.index, count: batch.count, title: batch.title || '' } : null,
  rework,                     // true: this call applied the user's review comments to built work
  // The change review is rendered from these.
  changes: changeLog,         // what was changed, by purpose, with the reason and any departure from the plan
  tests: testLog,             // each test, what it protects, and the engineer's estimate of its worth
  results: lastResults,       // the newest verdict per success criterion
  notYet,                     // criteria a later batch satisfies — not judged in this one
  refactors: refactorsApplied,
  hygiene,                    // what the repository's own tools ran, fixed, and still report
  hygienePath,
  growthChecks,               // measured growth against the design contract's statements
  commit,                     // {sha, message, problem} when a commit was requested and the work is clean
  base,
  changedFiles,
  verifyPassed,
  liveProven,                 // false: the suite may be green, but the running feature was never exercised
  liveCheckPrep,              // what the run prepared for the live check, and what it could not
  environmentIssues,          // the environment failed, not the code — fix it, then run again
  suiteGreen,                 // worktree fingerprint the full suite last PASSED on (says nothing about the
                              // live criteria — that's verifyPassed). A later step that wants a suite run
                              // (pre-push checks) recomputes the fingerprint and skips if it matches.
  verifyNeedsApproval,        // risky steps Verify declined to run — need human
  conflicts,                  // clash with requirements/plan — user decides
  impossibleCriteria,         // the target itself is wrong — only the user can fix the criterion
  escalations,                // the code surprised us mid-run — a human should look
  punted,                     // small things noticed and moved past — recorded, no action taken
  polishApplied,              // medium/low revisions batched and applied once, without re-review
  deferred,                   // recorded, intentionally not addressed
  unresolvedBlocking,         // high/critical findings still open after the cap
  agentFailures,              // agents that got no answer from their model — their checks did not happen
  requirementsPath: reqPath,
  planPath: planFilePath,
  outputTokens: (typeof budget !== 'undefined' && budget) ? budget.spent() : undefined,
}
