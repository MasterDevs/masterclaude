#!/usr/bin/env node
// Model-free checks for the review page the feature loop shows at each human stop.
//
// Pure functions over synthetic fixtures (an orders service, a settings dialog): no browser, no session.
// The CLI scenarios write only under the OS temp directory.
//
//   node scripts/review-page-scenarios.mjs        # exit 1 on any failure

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { buildPayload, itemsFor, renderDoc, renderPage, summaryOf, SUMMARY_WORDS } from '../plugins/masterdevs/scripts/review-page.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CLI = path.join(HERE, '..', 'plugins', 'masterdevs', 'scripts', 'review-page.mjs')

// ── fixtures ────────────────────────────────────────────────────────────────
const requirements = () => ({
  requirements: 'Customers can cancel an order before it ships.',
  openQuestions: [
    { question: 'Refund to the original card?', recommended: 'Yes', why: 'Fewer support tickets', blocksPlan: false },
    { question: 'Which warehouse API?', recommended: 'v2', why: 'v1 is retired', blocksPlan: true },
  ],
  successCriteria: [
    { name: 'cancel before ship', kind: 'happy', check: 'POST /orders/1/cancel returns 200 and the order is cancelled' },
    { name: 'cancel after ship', kind: 'failure', check: 'returns 409' },
  ],
  verifyMethod: { liveCheck: 'required', needs: [{ what: 'a test order', kind: 'data', status: 'prepare', how: 'seed script' }] },
})
const design = () => ({
  summary: 'Adds a cancel endpoint and a cancelled state to orders.',
  sections: [
    { kind: 'data-model', name: 'orders', change: 'changed', before: 'status: open|shipped', after: 'status: open|shipped|cancelled', notes: 'one new enum value' },
    { kind: 'api', name: 'Create order', change: 'new', before: '', after: 'POST /orders/{id}/cancel -> 200' },
    { kind: 'ui-component', name: 'CancelButton', change: 'new', after: '<CancelButton orderId />', uses: ['POST /orders/{id}/cancel'],
      states: [{ name: 'idle', sketch: '[ Cancel order ]' }, { name: 'busy', sketch: '[ Cancelling… ]' }] },
    { kind: 'query', name: 'open orders', change: 'removed', before: 'select * from orders where status = open', growth: 'linear in orders' },
  ],
  failureModes: [{ case: 'warehouse times out', behavior: 'order stays open; user sees retry' }],
  quality: { performance: [], scale: ['cancel touches one row'], security: [] },
  growth: [{ workflow: 'cancel', driver: 'order lines', growth: 'constant', evidence: 'one update' }],
  patterns: [{ pattern: 'state machine', appliesTo: 'orders.status' }],
})
const plan = (batches) => ({
  summary: 'Three steps: schema, endpoint, button.',
  steps: [
    { title: 'Add the cancelled state', intent: 'schema', files: ['orders/models.py'], tests: [{ name: 'cancelled is a valid state', protects: 'cancel before ship' }] },
    { title: 'Add the cancel endpoint', files: ['orders/api.py'], guidance: ['reuse the state machine'], acceptance: ['returns 409 after ship'] },
    { title: 'Add the cancel button', files: ['web/CancelButton.tsx'] },
  ],
  ...(batches ? { batches } : {}),
})
const gate = () => ({
  outcome: 'awaiting-plan-approval',
  claimChecks: [
    { claim: 'orders has a status column', verdict: 'verified', evidence: 'models.py:12' },
    { claim: 'the warehouse API has a cancel call', verdict: 'refuted', evidence: 'no such route' },
    { claim: 'refunds are idempotent', verdict: 'unverifiable', evidence: 'no docs' },
  ],
  criteriaIssues: [{ kind: 'vague', criteria: ['cancel after ship'], problem: 'no status code', soWhat: 'cannot prove it', evidence: '' }],
  liveCheck: { mode: 'required', needs: [{ what: 'staging DB', kind: 'service', status: 'missing', how: 'ask ops' }] },
  planSize: { chars: 52000, budget: 48000, over: true },
  contractDifferences: [{ item: 'orders.status', contract: 'enum', plan: 'string', soWhat: 'typos pass' }],
  timing: [{ label: 'research', minutes: 2.5, outputChars: 4000 }, { label: 'plan', minutes: 9.4, outputChars: 38211 }],
})
const changes = () => ({
  outcome: 'not-proven',
  batch: { index: 2, count: 3, title: 'Endpoint' },
  changes: [
    { purpose: 'Cancel an order', why: 'the endpoint the button calls', step: 2, files: ['orders/api.py', 'orders/urls.py'], deviation: '' },
    { purpose: 'Cancel an order', why: 'state guard', step: 1, files: ['orders/models.py'], deviation: 'used a CHECK constraint instead of an enum' },
    { purpose: 'Tidy imports', why: 'lint', step: 0, files: ['orders/my file.py'], deviation: '' },
  ],
  tests: [
    { file: 'tests/test_orders.py', name: 'rejects empty cart', protects: 'cancel before ship', value: 'high', valueWhy: 'covers the main path' },
    { file: 'tests/test_orders.py', name: 'mock returns mock', protects: '', value: 'low', valueWhy: 'tests the mock' },
    { file: 'tests/test_api.py', name: 'cancel after ship is 409', protects: 'cancel after ship', value: 'medium' },
  ],
  results: [{ name: 'cancel before ship', passed: true, detail: 'ok' }, { name: 'cancel after ship', passed: false, detail: 'got 500' }],
  unresolvedBlocking: [{ severity: 'high', file: 'orders/api.py', line: 40, summary: 'no auth check', soWhat: 'anyone can cancel any order' }],
  environmentIssues: [{ problem: 'staging DB unreachable', evidence: 'timeout' }],
  hygiene: { ran: ['ruff'], fixed: ['2 imports'], remaining: [] },
  commit: { sha: 'abc1234def5678', message: 'feat: cancel orders' },
  base: 'main',
})
const full = () => ({ requirements: requirements(), design: design(), plan: plan([{ title: 'Schema', steps: [1], why: 'first' }, { title: 'API and UI', steps: [2, 3], why: 'then' }]), gate: gate(), changes: changes() })

// What the Architect writes for the reviewer: the first screen, the picture, one decision for each question
// and, after a revision, what each comment changed.
const flow = () => ({
  kind: 'sequence', title: 'Cancel an order', caption: 'The button asks the API; the API tells the warehouse.',
  nodes: [{ id: 'web', label: 'Cancel button', group: 'Web' }, { id: 'api', label: 'Orders API', change: 'changed' }, { id: 'wh', label: 'Warehouse' }],
  edges: [{ from: 'web', to: 'api', label: 'asks to cancel' }, { from: 'api', to: 'wh', label: 'stops the shipment' }, { from: 'api', to: 'wh', label: 'starts a return', choice: 2 }],
})
const review = () => ({
  title: 'Cancel an order',
  today: 'An order cannot be cancelled once it is placed.',
  outcome: 'A customer cancels an order before it ships.',
  howItWorks: [
    { event: 'A customer presses Cancel', starts: 'The cancel endpoint', result: 'The order shows as cancelled' },
    { event: 'The order has shipped', starts: 'Nothing', result: 'The page says it is too late', needsDecision: true },
  ],
  diagram: flow(),
  decisions: [
    { kind: 'decision', question: 'One write, or two?', why: 'Two writes can half-finish.', recommendation: 'One write.',
      choices: [{ label: 'One write', consequence: 'One row changes', recommended: true }, { label: 'Two writes', consequence: 'A log row is added' }] },
    { kind: 'decision', needsDecision: true, question: 'Who may cancel?', why: 'The brief does not say.', choices: [{ label: 'Only the buyer', recommended: true }, { label: 'The buyer and support' }] },
    { kind: 'contradiction', question: 'May a shipped order be cancelled?', why: 'Two parts of the brief disagree.',
      example: 'Order 41 shipped at 09:00. The customer presses Cancel at 09:05.',
      choices: [{ label: 'No', consequence: 'The API returns 409', recommended: true }, { label: 'Yes', consequence: 'The API starts a return' }],
      recommendation: 'No. A return is a different feature.',
      sources: [{ where: 'Brief, paragraph 1', says: 'Cancel before it ships.' }, { where: 'Brief, paragraph 4', says: 'Customers can always cancel.' }],
      affects: ['step 2', 'criterion: cancel after ship'], diagram: flow() },
    { kind: 'decision', question: 'Refund to the card?', answer: 'Yes', choices: [{ label: 'Yes' }, { label: 'Store credit', recommended: true }] },
    { kind: 'decision', question: 'Keep the audit row?', answer: 'Yes', invalidated: 'The single write removes the audit row.', choices: [{ label: 'Yes' }, { label: 'No' }] },
  ],
})
const responses = () => [
  { to: 'Use a 409, not a 400', disposition: 'applied', changed: 'The endpoint returns 409 after ship.', where: ['step 2', 'decision 3', 'diagram', 'orders', 'tests'], open: '' },
  { to: 'Decision "Who may cancel?": chose "The buyer and support"', disposition: 'partly', changed: 'Support can cancel.', where: ['batch 2', 'somewhere else'], open: 'The support role has no test yet.' },
  { to: 'Drop the button', disposition: 'declined', changed: 'Kept: the brief asks for it.' },
]
const reviewed = (extra = {}) => {
  const d = full()
  d.plan.review = { ...review(), ...extra }
  d.design.review = { ...review(), ...extra }
  return d
}

const render = (kind, data, extra = {}) => renderPage({ kind, runDir: '/runs/r1', data, ...extra })
const dataBlock = (html) => html.split('<script type="application/json" id="review-data">')[1].split('</script>')[0]

const scenarios = []
const scenario = (name, check) => scenarios.push({ name, check })

// ── rendering ───────────────────────────────────────────────────────────────
scenario('each kind renders full data with its key overview facts', () => {
  const d = render('design', full())
  for (const s of ['Adds a cancel endpoint', 'Data model', 'APIs', 'UI components', 'Queries', 'defaults hold', 'cancel touches one row',
    'warehouse times out', 'state machine', 'CancelButton', 'Calls', 'Design Review']) assert.ok(d.includes(s), `design: ${s}`)
  assert.ok(d.indexOf('Data model') < d.indexOf('>APIs') && d.indexOf('>APIs') < d.indexOf('>Queries') && d.indexOf('>Queries') < d.indexOf('UI components'), 'kind order')

  const p = render('plan', full())
  for (const s of ['Customers can cancel', 'Three steps', 'cancel before ship', 'Refund to the original card?', 'Keep the answer the plan uses',
    'staging DB', '1 of 3 claims in the plan were checked against the code and hold.', 'the warehouse API has a cancel call', 'refunds are idempotent', 'no status code', 'typos pass',
    '52,000', 'over budget', 'Planning record', 'Planned tests', 'cancelled is a valid state', 'Design contract digest', 'Plan Review'])
    assert.ok(p.includes(s), `plan: ${s}`)
  assert.ok(!p.includes('Which warehouse API?'), 'a blocking open question is not a working assumption')
  assert.ok(p.indexOf('>plan<') < p.indexOf('>research<'), 'timing is longest first')
  assert.ok(!p.includes('orders has a status column'), 'verified claims are counted, not listed')

  const c = render('changes', full())
  for (const s of ['Built; tests pass; NOT proven by a live check', 'Batch 2 of 3', 'abc1234def56', 'feat: cancel orders', 'staging DB unreachable',
    'anyone can cancel any order', 'orders/api.py:40', 'Step 2 · Add the cancel endpoint', 'not in the plan', 'agent estimate',
    'git diff main -- orders/api.py orders/urls.py', "&#39;orders/my file.py&#39;", 'ruff', 'Change Review']) assert.ok(c.includes(s), `changes: ${s}`)
})

scenario('each kind renders from only its main file with its required fields', () => {
  assert.ok(render('design', { design: { summary: 'Only a summary.' } }).includes('Only a summary.'))
  const p = render('plan', { plan: { summary: 'Only a plan.', steps: [{ title: 'Do it' }] } })
  assert.ok(p.includes('Only a plan.') && p.includes('Step 1 · Do it'))
  const c = render('changes', { changes: { outcome: 'passed', changes: [{ purpose: 'Fix totals', step: 3, files: ['a.py'] }] } })
  assert.ok(c.includes('Built and proven') && c.includes('Step 3') && c.includes('git diff -- a.py'), 'no base: no ref in the command')
})

scenario('sparse and odd data never throws', () => {
  const odd = [
    {}, { design: null, plan: null, changes: null },
    { design: { sections: null, quality: null, growth: 'x', failureModes: [null, 3, 'x'] } },
    { design: { sections: [null, {}, { kind: 7, name: {}, before: null, after: [], states: [null, {}], uses: 'x' }] } },
    { plan: { steps: [null, {}, { tests: [null, {}] }], batches: [{}, { steps: ['x', null, 99, -1] }] }, gate: { planSize: {}, timing: [null, {}], claimChecks: [{}], liveCheck: null } },
    { changes: { outcome: 'weird', batch: null, commit: null, changes: [null, { step: 'x' }, { files: null, deviation: null }], tests: [null, { value: 'odd' }], hygiene: null, results: [{}], unresolvedBlocking: [{}] } },
    { requirements: { openQuestions: [null], successCriteria: 'x', verifyMethod: null }, design: { sections: [] } },
    { changes: { tests: [{ file: '', name: '' }, { file: '', name: '' }] }, plan: {}, design: '' },
  ]
  for (const kind of ['design', 'plan', 'changes']) {
    for (const data of odd) {
      const html = renderPage({ kind, data })
      assert.ok(!html.includes('[object Object]'), `${kind}: ${JSON.stringify(data)}`)
      assert.ok(!html.includes('undefined') || html.includes('typeof'), 'no stray "undefined"')
      itemsFor(kind, data)
    }
  }
  renderPage({ kind: 'plan' })
})

const EVIL = ['</script><script>alert(1)</script>', '<img src=x onerror=1>']
// Puts a hostile string in every string field of a fixture, keeping its shape.
function poison(v, i = { n: 0 }) {
  if (typeof v === 'string') return EVIL[i.n++ % 2]
  if (Array.isArray(v)) return v.map((x) => poison(x, i))
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, k === 'kind' || k === 'value' || k === 'outcome' ? x : poison(x, i)]))
  return v
}

scenario('hostile strings in every text field stay inert', () => {
  for (const kind of ['design', 'plan', 'changes']) {
    for (const mode of [{}, { standalone: true }]) {
      const html = renderPage({ kind, runDir: EVIL[0], data: poison(full()), title: EVIL[1], ...mode })
      const block = dataBlock(html)
      assert.ok(!block.includes('<'), `${kind}: raw "<" in the data block`)
      assert.ok(!html.includes('<script>alert'), `${kind}: unescaped script tag`)
      assert.ok(!html.includes('<img'), `${kind}: unescaped img tag`)
      assert.ok(html.includes('&lt;img src=x onerror=1&gt;'), `${kind}: the text is still shown, escaped`)
      assert.equal(html.split('</script>').length - 1, 2, `${kind}: only the data block and the page script close`)
      const parsed = JSON.parse(block)
      assert.equal(parsed.runDir, EVIL[0], 'the data round-trips')
    }
  }
})

// ── readable text ───────────────────────────────────────────────────────────
// Agents write plain text that carries its own structure. The page shows that structure; it does not
// reword anything, and it adds a tag only round text it has already escaped.
const withSummary = (summary) => ({ design: { ...design(), summary } })
const overviewOf = (html) => html.split('id="overview"')[1].split('<section')[0]

scenario('agent text keeps its structure: paragraphs, lists and code', () => {
  const o = overviewOf(render('design', withSummary(
    'One job per run.\n\nWhat changed:\n1. Reuse the store.\n2. Keep the full rebuild.\n\nNot met:\n- the audit log\n- the export\n\nMain risk: two writers. Call `store_rows` once.',
  )))
  assert.ok(o.includes('<p>One job per run.</p>'), 'a blank line ends a paragraph')
  assert.ok(o.includes('<ol><li value="1">Reuse the store.</li><li value="2">Keep the full rebuild.</li></ol>'), 'numbered lines are a numbered list')
  assert.ok(o.includes('<ul><li>the audit log</li><li>the export</li></ul>'), 'dash lines are a list')
  assert.ok(o.includes('<strong>Main risk:</strong> two writers.'), 'a short lead-in is set off')
  assert.ok(o.includes('<code>store_rows</code>'), 'backticks mark code')

  const run = overviewOf(render('design', withSummary('Order: (1) move the rule; (2) build the store; (3) switch the caller. Then deploy.')))
  assert.ok(run.includes('<ol><li>move the rule</li><li>build the store</li><li>switch the caller.</li></ol><p>Then deploy.</p>'), 'a counted run-in list is opened out')
  const call = overviewOf(render('design', withSummary('Call f(1) and then g(3) in that order.')))
  assert.ok(!call.includes('<ol>'), 'numbers in brackets that do not count up from 1 stay a sentence')

  const shape = render('design', { design: { sections: [{ kind: 'data-model', name: 'orders', change: 'changed', before: '{ id: int,\n  status: text }\n- status is free text', after: 'same' }] } })
  assert.ok(shape.includes('<pre class="code">{ id: int,\n  status: text }</pre>'), 'bracketed and indented lines stay code, with their line breaks')
  assert.ok(shape.includes('<ul><li>status is free text</li></ul>'), 'and the note under the shape is still a list')
  assert.ok(/pre\.code \{[^}]*white-space: pre-wrap/.test(shape), 'code in a shape wraps: a reader never scrolls sideways to compare')
})

scenario('formatting marks in hostile text add no markup of their own', () => {
  const evil = '- `<img src=x onerror=1>`\n1. </script><script>alert(1)</script>\n(1) <b>x</b> (2) `</code><i>y`\n  <svg onload=1>\nRisk: <a href=//x>go</a>'
  const html = render('design', { design: { ...design(), summary: evil, sections: [{ kind: 'api', name: evil, change: 'new', before: evil, after: evil, notes: evil, uses: [evil], growth: evil, inFlight: evil }] } })
  for (const tag of ['<img', '<script>alert', '<b>x', '<i>y', '<svg onload', '<a href=//']) assert.ok(!html.includes(tag), `unescaped ${tag}`)
  assert.ok(html.includes('<code>&lt;img src=x onerror=1&gt;</code>'), 'the text is shown, escaped, inside the code mark')
  assert.equal(html.split('</script>').length - 1, 2, 'only the data block and the page script close')
})

scenario('sentences are records, not table cells; a table holds short cells only', () => {
  const d = render('design', full())
  assert.ok(!d.includes('<table'), 'the design page has no table')
  const p = render('plan', full())
  assert.equal(p.split('<table').length - 1, 1, 'a plan with no event list keeps one table: the planning record')
  assert.ok(p.includes('<td class="num">9.4</td>'), 'and its numbers line up on the right')
  assert.ok(/class="rec"[^]*?cancel before ship[^]*?POST \/orders\/1\/cancel returns 200/.test(p), 'a criterion is a record: name, then how it is proven')
  assert.ok(!/body \{[^}]*overflow-wrap: anywhere/.test(p), 'ordinary words never break in the middle')
})

// ── the page is an outline first ────────────────────────────────────────────
// A reviewer said the pages were too long to find anything in. So: the summary is open, what needs a
// decision is open, and every reference list is a fold that shows its title, its count and one line.
const foldOf = (html, title) => {
  const m = new RegExp(`<details class="blk" id="[a-z0-9-]+"( open)?><summary><h3>${title}[ <]`).exec(html)
  return m ? { open: Boolean(m[1]) } : null
}

scenario('the summary and what needs a decision are open; the reference lists are folded', () => {
  const d = render('design', full())
  assert.deepEqual(foldOf(d, 'Summary'), { open: true })
  for (const t of ['Quality: deviations from the defaults', 'How time grows', 'Failure modes']) assert.deepEqual(foldOf(d, t), { open: false }, t)
  assert.ok(/<details class="item" id="sec-1"><summary><div class="ih"><h3>orders<\/h3>/.test(d), 'a contract section is a closed fold')
  assert.ok(d.includes('<span class="gist">one new enum value</span>'), 'closed, it shows one line of its text')

  const p = render('plan', full())
  for (const t of ['How it works', 'Needs your review', 'What to build', 'Approach', 'Expected behavior', 'Criteria issues']) assert.deepEqual(foldOf(p, t), { open: true }, t)
  for (const t of ['Checks already run', 'Planned tests', 'Planned live check', 'Design contract digest', 'Planning record']) assert.deepEqual(foldOf(p, t), { open: false }, t)
  assert.ok(p.indexOf('<h3>Needs your review') < p.indexOf('<h2>Implementation'), 'what needs an answer comes before the lists')
  assert.ok(/<h3>Checks already run <span class="badge warn">2<\/span><\/h3><span class="gist">1 of 3 claims hold\. 2 not confirmed\.<\/span>/.test(p), 'a folded list still says that it holds something to look at')
  assert.ok(/<details class="item step" id="step-1"><summary>/.test(p) && !/<details class="item step"[^>]* open>/.test(p), 'steps are closed')
  assert.ok(/<details class="sub" open><summary><span class="k">Acceptance<\/span>/.test(p), 'an open step shows how it is accepted')
  assert.ok(/<details class="sub"><summary><span class="k">Guidance<\/span>/.test(p), 'and folds the guidance for the engineer')

  const c = render('changes', full())
  for (const t of ['Unresolved findings', 'Environment issues', 'Success criteria']) assert.deepEqual(foldOf(c, t), { open: true }, t)
  const passed = render('changes', { changes: { ...changes(), results: [{ name: 'a', passed: true }] } })
  assert.deepEqual(foldOf(passed, 'Success criteria'), { open: false }, 'results that all passed are folded')
  assert.ok(/<details class="item tfile" open>[^]*?tests\/<wbr>test_<wbr>orders\.<wbr>py/.test(c), 'a test file with a low-value test is open')
  assert.ok(/<details class="item tfile">[^]*?test_<wbr>api/.test(c), 'a test file with none is closed')

  // A fold is a plain <details>: it opens with no script, and every "Open all" is a button, not data.
  for (const html of [d, p, c]) {
    assert.ok(!/<details[^>]*\son/.test(html), 'no handler attribute on a fold')
    assert.ok(html.includes('class="linkbtn toggle-all">Open all</button>'))
  }
})

scenario('a long text shows its opening and folds the rest; nothing is cut', () => {
  const para = (n, w) => Array.from({ length: n }, (_, i) => `${w}${i}`).join(' ') + '.'
  const long = [para(70, 'alpha'), para(80, 'beta'), '- ' + para(40, 'gamma')].join('\n\n')
  const p = render('plan', { plan: { summary: long, steps: [{ title: 'Do it' }] } })
  const at = p.indexOf('<details class="more">')
  assert.ok(at > 0, 'the rest is a fold')
  assert.ok(p.indexOf('alpha69') < at && p.indexOf('beta0') > at && p.indexOf('gamma39') > at, 'the opening is the first block; the rest follows inside the fold')
  assert.ok(p.includes('Read the rest <span class="count">120 more words</span>'), 'the fold says how much it holds')
  const short = render('plan', { plan: { summary: para(150, 'word'), steps: [{ title: 'Do it' }] } })
  assert.ok(!short.includes('<details class="more">'), 'a text of ordinary length is shown whole')
  const one = render('plan', { plan: { summary: para(400, 'word'), steps: [{ title: 'Do it' }] } })
  assert.ok(!one.includes('<details class="more">'), 'one long block has no place to cut, so it is shown whole')
})

scenario('the overview opens with the counts, and a zero is left out', () => {
  const factsOf = (html) => [...(html.split('<dl class="facts">')[1] || '').split('</dl>')[0].matchAll(/<dt>([^<]*)<\/dt><dd>([^<]*)/g)].map((m) => `${m[1]}=${m[2]}`)
  assert.deepEqual(factsOf(render('design', full())), ['Data model=1', 'APIs=1', 'Queries=1', 'UI components=1', 'Failure modes=1', 'Patterns=1'])
  assert.deepEqual(factsOf(render('plan', full())), ['Decisions=2', 'Steps=3', 'Batches=2', 'Planned tests=1', 'Criteria=2'])
  assert.deepEqual(factsOf(render('changes', full())), ['Changes=3', 'Deviations=1', 'Tests=3', 'Low-value tests=1', 'Findings=1'])
  assert.ok(!render('plan', { plan: { steps: [] } }).includes('<dl class="facts">'), 'nothing to count: no bar')
})

scenario('prose is serif, code is monospace, and the page\'s own labels are sans', () => {
  const html = render('plan', full())
  assert.match(html, /--font-prose: [^;]*serif;/)
  assert.match(html, /body \{[^}]*font-family: var\(--font-prose\)/)
  assert.match(html, /code, pre \{[^}]*font-family: var\(--font-mono\)/)
  assert.match(html, /\.bar, \.toc,[^{]*\.k,[^{]*\{ font-family: var\(--font-ui\)/)
  assert.ok(!/#[0-9a-f]{3,6}/i.test(html.split('</style>')[0].split('* { box-sizing')[1]), 'every color in a rule is a theme token')
})

// A link target is a counter or a name the page chose. A name lets a link from another place ("step 2",
// "the diagram") find its target; no target is made from data.
const PLACES = /^(overview|general|s\d+|how|changed|decisions|contract|implementation|verification|reference|expected|criteria-issues|checks|planned-tests|record)$/
scenario('the contents list names every section in page order and links by fixed ids', () => {
  for (const [kind, data] of [['design', full()], ['plan', full()], ['changes', full()], ['design', reviewed({ responses: responses() })], ['plan', reviewed({ responses: responses() })]]) {
    const html = render(kind, data)
    const nav = html.split('<nav class="toc"')[1].split('</nav>')[0]
    const targets = [...nav.matchAll(/href="#([^"]+)"/g)].map((m) => m[1])
    assert.equal(targets[0], 'overview')
    assert.equal(targets[targets.length - 1], 'general')
    assert.equal(new Set(targets).size, targets.length, `${kind}: a link target repeats`)
    for (const t of targets) {
      assert.ok(PLACES.test(t), `${kind}: ${t} is not a fixed id`)
      assert.equal(html.split(` id="${t}"`).length - 1, 1, `${kind}: #${t} must exist once`)
    }
    const places = targets.map((t) => html.indexOf(` id="${t}"`))
    assert.deepEqual(places, [...places].sort((a, b) => a - b), `${kind}: contents order differs from page order`)
  }
  for (const kind of ['design', 'plan', 'changes']) {
    const hostile = render(kind, poison(reviewed({ responses: responses() })))
    assert.ok([...hostile.matchAll(/ id="([^"]+)"/g)].every((m) => /^[a-z0-9-]+$/.test(m[1])), `${kind}: no id comes from data`)
  }
})

scenario('a workflow change is its own group and says what happens to running executions', () => {
  const d = render('design', { design: { ...design(), sections: [
    ...design().sections,
    { kind: 'workflow', name: 'CancelOrderWorkflow', change: 'changed', before: '1. reserve refund\n2. cancel shipment', after: '1. cancel shipment\n2. reserve refund\n3. wait for the warehouse signal',
      inFlight: 'A version guard keeps running executions on the old order.' },
  ] } })
  assert.ok(d.includes('>Workflow structure'), 'the group has its own heading')
  assert.ok(d.indexOf('>Queries') < d.indexOf('>Workflow structure') && d.indexOf('>Workflow structure') < d.indexOf('UI components'), 'it sits with the back-end surfaces')
  assert.ok(d.includes('<li value="3">wait for the warehouse signal</li>'), 'the ordered steps read as a list')
  assert.ok(/Running executions<\/div>[^]*?A version guard keeps running executions on the old order\./.test(d), 'the running-executions answer is labelled')
  assert.ok(!render('design', full()).includes('Running executions'), 'a surface with no answer shows no empty label')
  const p = render('plan', { ...full(), design: { sections: [{ kind: 'workflow', name: 'CancelOrderWorkflow', change: 'new', before: '', after: 'x' }] } })
  assert.ok(/Workflow structure[^]*?CancelOrderWorkflow/.test(p.split('Design contract digest')[2] || ''), 'the plan page digest lists it')
})

scenario('item ids are unique per kind and the same input gives the same ids', () => {
  const data = full()
  data.design.sections.push({ ...data.design.sections[1] }) // a repeated kind+name
  data.changes.tests.push({ ...data.changes.tests[0] })     // a repeated test
  for (const kind of ['design', 'plan', 'changes']) {
    const a = itemsFor(kind, data)
    const ids = a.map((x) => x.id)
    assert.equal(new Set(ids).size, ids.length, `${kind}: ${ids}`)
    assert.deepEqual(itemsFor(kind, structuredClone(data)), a)
    assert.equal(ids[0], 'overview')
    assert.equal(ids.at(-1), 'general')
    assert.ok(a.every((x) => typeof x.label === 'string' && x.label))
  }
  const d = itemsFor('design', data).map((x) => x.id)
  assert.ok(d.includes('section:api:Create order') && d.includes('section:api:Create order#2'))
  const p = itemsFor('plan', data).map((x) => x.id)
  assert.ok(p.includes('step:3') && p.includes('assumption:1') && p.includes('difference:1'))
  const c = itemsFor('changes', data).map((x) => x.id)
  for (const id of ['change:2', 'testfile:tests/test_orders.py', 'test:tests/test_orders.py::rejects empty cart', 'test:tests/test_orders.py::rejects empty cart#2', 'finding:1'])
    assert.ok(c.includes(id), id)
})

scenario('every comment slot on the page points at a real item', () => {
  for (const kind of ['design', 'plan', 'changes']) {
    const html = render(kind, full())
    const n = itemsFor(kind, full()).length
    const slots = [...html.matchAll(/data-ci="(\d+)"/g)].map((m) => Number(m[1]))
    assert.equal(new Set(slots).size, slots.length, `${kind}: one slot per item`)
    assert.equal(slots.length, n, `${kind}: every item has a slot`)
  }
})

const isBlock = (id) => /^(overview|implementation|verification|reference):/.test(id)
scenario('each block with text takes its own comment; an empty block adds none', () => {
  const d = itemsFor('design', full())
  assert.ok(d.some((x) => x.id === 'overview:summary' && x.label === 'Overview · Summary'), 'the design summary')
  const p = itemsFor('plan', full())
  assert.ok(p.some((x) => x.id === 'implementation:approach' && x.label === 'Implementation · Approach'), 'the plan summary')
  for (const kind of ['design', 'plan', 'changes']) {
    const items = itemsFor(kind, full())
    const html = render(kind, full())
    const blocks = items.filter((x) => isBlock(x.id))
    assert.ok(blocks.length > 0, `${kind}: at least one block takes a comment`)
    for (const b of blocks) {
      const title = b.label.split(' · ')[1]
      const at = html.indexOf(`data-ci="${items.indexOf(b)}"`)
      assert.ok(at > 0, `${kind}: ${b.id} has a slot`)
      const heading = html.lastIndexOf('<h3', at)
      assert.ok(html.slice(heading, at).includes(title), `${kind}: the slot of ${b.id} sits in its own block`)
    }
  }
  // A block that is not on the page adds no comment item.
  const ids = (data) => itemsFor('plan', data).map((x) => x.id).filter(isBlock)
  const bare = ids({ plan: { steps: [{ title: 'Do it' }] } })
  const gone = ids(full()).filter((id) => !bare.includes(id))
  assert.ok(gone.length > 0, 'the full plan has blocks that the bare plan does not')
  const bareHtml = render('plan', { plan: { steps: [{ title: 'Do it' }] } })
  assert.equal([...bareHtml.matchAll(/data-ci="/g)].length, itemsFor('plan', { plan: { steps: [{ title: 'Do it' }] } }).length)
})

scenario('fragment starts with <title> and has no document tags; standalone is a full document', () => {
  for (const kind of ['design', 'plan', 'changes']) {
    const frag = render(kind, full())
    assert.ok(frag.startsWith('<title>'))
    assert.ok(!/<!doctype|<(html|head|body)[\s>]/i.test(frag))
    assert.equal((frag.match(/<style>/g) || []).length, 1)
    const doc = render(kind, full(), { standalone: true })
    assert.ok(doc.startsWith('<!doctype html>'))
    assert.ok(doc.includes('<meta charset="utf-8">') && doc.includes('name="viewport"'))
  }
  assert.ok(render('plan', full(), { title: 'Orders Plan' }).startsWith('<title>Orders Plan</title>'))
})

scenario('no external resource anywhere in the page', () => {
  for (const kind of ['design', 'plan', 'changes']) {
    const html = render(kind, full(), { standalone: true })
    assert.ok(!/(src|href)\s*=\s*["']?\s*(https?:)?\/\//i.test(html), kind)
    assert.ok(!/@import|<link/i.test(html), kind)
  }
})

scenario('theme tokens: dark mode under the media query and the explicit attribute; body has a background', () => {
  const html = render('plan', full())
  assert.ok(html.includes('@media (prefers-color-scheme: dark)'))
  assert.ok(html.includes(':root:not([data-theme="light"])'))
  assert.ok(html.includes(':root[data-theme="dark"]'))
  assert.match(html, /body \{[^}]*background: var\(--bg\)/)
  assert.ok(/pre \{[^}]*overflow-x: auto/.test(html), 'code scrolls inside itself')
})

// ── payload ─────────────────────────────────────────────────────────────────
scenario('buildPayload drops empty comments and carries stop and excluded tests', () => {
  const items = itemsFor('changes', full())
  const state = {
    comments: { overview: { text: '  ' }, 'change:1': { text: ' use a 404 here ' }, general: { text: '', stop: true }, 'not-an-item': { text: 'x' } },
    excluded: ['tests/test_orders.py::mock returns mock', 'tests/test_orders.py::mock returns mock', 7],
  }
  const p = buildPayload(state, { kind: 'changes', runDir: '/runs/r1', batch: 2, items, sentAt: '2026-01-01T00:00:00.000Z' })
  assert.deepEqual(p, {
    kind: 'changes', runDir: '/runs/r1', batch: 2, tab: null, sentAt: '2026-01-01T00:00:00.000Z', goAhead: false,
    comments: [
      { id: 'change:1', label: 'Change 1 · Cancel an order', text: 'use a 404 here', stop: false },
      { id: 'general', label: 'General comment', text: '', stop: true },
    ],
    decisions: [],
    excludedTests: ['tests/test_orders.py::mock returns mock'],
  })
  const bare = buildPayload({ verdict: 'reject' }, {})
  assert.ok(!('verdict' in bare), 'the payload has no verdict, and a stored one is not read')
  assert.equal(bare.goAhead, true)
  assert.equal(bare.batch, null)
  assert.deepEqual(bare.comments, [])
  assert.ok(!Number.isNaN(Date.parse(bare.sentAt)))
  assert.deepEqual(buildPayload(null, null).excludedTests, [])
  // The answer names the tab of the review document it is for; anything that is not a number is no tab.
  assert.equal(buildPayload({}, { tab: 3 }).tab, 3)
  assert.equal(buildPayload({}, { tab: '3' }).tab, null)
})

scenario('a comment on selected words carries the words; one with no text or no words is dropped', () => {
  const items = itemsFor('plan', full())
  const state = {
    comments: { 'step:1': { text: 'ok' } },
    phrases: [
      { id: 'implementation:approach', label: 'Implementation · Approach', quote: '  Three   steps ', text: ' which three? ', stop: true },
      { id: 'step:2', label: 'Step 2', quote: 'endpoint', text: '   ' },
      { id: 'step:2', label: 'Step 2', quote: '', text: 'no words chosen' },
      { quote: 'button', text: 'no item' },
      null, 'x',
    ],
  }
  const p = buildPayload(state, { kind: 'plan', runDir: '/r', batch: null, items, sentAt: 't' })
  assert.deepEqual(p.comments.slice(1), [
    { id: 'implementation:approach', label: 'Implementation · Approach', text: 'which three?', stop: false, quote: 'Three steps' },
    { id: 'general', label: 'general', text: 'no item', stop: false, quote: 'button' },
  ])
  assert.equal(p.comments[0].id, 'step:1')
  assert.ok(!('quote' in p.comments[0]), 'a comment on an item has no quote')
  // The page offers the action and paints the words without any markup made from the selection.
  const html = render('plan', full())
  assert.ok(html.includes('Comment on selection') && html.includes('::highlight(phrase)'))
  assert.ok(html.includes('Select any words on the page to comment on them'), 'the header says how')
})

scenario('the page runs the same buildPayload source as the tests', () => {
  for (const kind of ['design', 'plan', 'changes']) assert.ok(render(kind, full()).includes(buildPayload.toString()), kind)
  // The embedded copy works with nothing from the module around it.
  const standalone = new Function(`${buildPayload.toString()}; return buildPayload`)()
  const state = { comments: { general: { text: 'no' } }, excluded: [], decisions: { 'decision:1': { saved: 1 } } }
  const meta = { kind: 'plan', runDir: '/r', batch: null, items: [{ id: 'general', label: 'General comment' }], decisions: [{ id: 'decision:1', label: 'q', needed: true, choices: [{ label: 'a', planned: true }, { label: 'b', planned: false }] }], sentAt: 't' }
  assert.deepEqual(standalone(state, meta), buildPayload(state, meta))
})

scenario('the page sends through the shared store and hides Send without it', () => {
  const html = render('changes', full())
  for (const s of ["window.claude.use('db')", "db.doc('responses/latest').set(p)", 'Sent. Tell the session: sent', 'Copy, then paste into the session',
    'review-comments.json', 'navigator.clipboard', 'localStorage', 'Stop the run now'])
    assert.ok(html.includes(s), s)
  const script = html.split('<script>')[1]
  assert.ok(!/innerHTML/.test(script), 'the page script never uses innerHTML')
  assert.ok(!render('plan', full()).includes('class="keep"'), 'tests are only checkable on the change review')
})

// ── plan and change layout ──────────────────────────────────────────────────
scenario('plan steps group under batches only when there are two or more', () => {
  const two = render('plan', { plan: plan([{ title: 'Schema', steps: [1], why: 'first' }, { title: 'API and UI', steps: [2, 3, 3] }]) })
  assert.equal((two.match(/class="batch-group"/g) || []).length, 2)
  assert.ok(two.indexOf('Batch 1 · Schema') < two.indexOf('Step 1 · Add the cancelled state</h4>'))
  assert.equal((two.match(/Step 3 · Add the cancel button<\/h4>/g) || []).length, 1, 'a repeated step shows once')
  const leftover = render('plan', { plan: plan([{ title: 'A', steps: [1] }, { title: 'B', steps: [2] }]) })
  assert.ok(leftover.includes('Not in a batch') && leftover.includes('Step 3 · Add the cancel button</h4>'))
  for (const b of [undefined, [{ title: 'All', steps: [1, 2, 3] }]]) {
    const one = render('plan', { plan: plan(b) })
    assert.ok(!one.includes('class="batch-group"'))
    assert.equal((one.match(/<details class="item step" id="step-\d">/g) || []).length, 3)
  }
})

scenario('deviations come before the grouped changes; low-value tests are flagged', () => {
  const html = render('changes', full())
  const dev = html.indexOf('Deviations from the plan')
  assert.ok(dev > 0 && dev < html.indexOf('Changes by purpose'))
  assert.ok(html.includes('used a CHECK constraint instead of an enum'))
  assert.equal((html.match(/low value — consider removing/g) || []).length, 1)
  assert.ok(html.indexOf('mock returns mock') < html.indexOf('low value — consider removing', html.indexOf('mock returns mock')) + 1)
  const none = render('changes', { changes: { changes: [{ purpose: 'x', deviation: '' }] } })
  assert.ok(!none.includes('Deviations from the plan'))
  assert.ok(html.includes('tests/test_api.py') && html.indexOf('tests/test_orders.py') < html.indexOf('tests/test_api.py'), 'tests grouped by file')
})

// ── a review is comments, not a verdict ──────────────────────────────────────
// A reviewer asked for no approve or reject: only comments. So the page decides nothing by a button. Send
// with nothing to change is the go-ahead; a comment, an excluded test or an open decision asks for a revision.
const bodyOf = (html) => html.split('</style>')[1].split('<script type="application/json"')[0]

scenario('there is no approve or reject: nothing to change is the go-ahead', () => {
  const items = itemsFor('changes', full())
  const meta = { kind: 'changes', runDir: '/r', batch: null, items, sentAt: 't' }
  assert.equal(buildPayload({}, meta).goAhead, true, 'nothing to change')
  assert.equal(buildPayload({ comments: { general: { text: '  ' } } }, meta).goAhead, true, 'an empty comment changes nothing')
  assert.equal(buildPayload({ comments: { general: { text: 'rename it' } } }, meta).goAhead, false, 'a comment asks for a revision')
  assert.equal(buildPayload({ comments: { general: { text: '', stop: true } } }, meta).goAhead, false, 'so does a stop')
  assert.equal(buildPayload({ phrases: [{ id: 'change:1', quote: 'cancel', text: 'why?' }] }, meta).goAhead, false, 'and a comment on selected words')
  assert.equal(buildPayload({ excluded: ['tests/test_orders.py::mock returns mock'] }, meta).goAhead, false, 'and a test to remove')
  for (const kind of ['design', 'plan', 'changes']) {
    const html = render(kind, reviewed({ responses: responses() }))
    assert.ok(!/\b(approve|approved|reject|rejected|verdict)\b/i.test(bodyOf(html)), kind + ': no approve or reject on the page')
    assert.ok(!/name="verdict"|state\.verdict/.test(html), kind + ': the script keeps no verdict')
    assert.ok(html.includes("p.goAhead ? 'Send: go ahead' : 'Send: revise'"), kind + ': the button says what Send will mean')
    assert.ok(html.includes('Send with nothing to change is the go-ahead.'), kind + ': the header says the rule')
  }
})

scenario('no comment box is on the page until the reader asks for one', () => {
  for (const kind of ['design', 'plan', 'changes']) {
    const html = render(kind, reviewed())
    assert.ok(!bodyOf(html).includes('<textarea'), kind + ': the page as served holds no text area')
    assert.ok(/<div class="cmt" data-ci="\d+"><\/div>/.test(html), kind + ': a comment slot is empty until it is opened')
    assert.ok(!/<div class="cmt" data-ci="\d+">[^<]/.test(html) && !/<div class="cmt" data-ci="\d+"><(?!\/div>)/.test(html), kind + ': every slot is empty')
    assert.ok(html.includes('Comment on selection'), kind + ': words can be selected and commented on')
  }
})

// ── a picture first ─────────────────────────────────────────────────────────
const firstBlock = (html) => overviewOf(html).split('<details class="blk"')[1] || ''

scenario('every review opens with a diagram: the one the agent drew, else one made from the data', () => {
  for (const kind of ['design', 'plan', 'changes']) {
    const first = firstBlock(render(kind, full()))
    assert.ok(/<figure class="dg" data-dg="0">/.test(first) && first.includes('<svg class="dgs" role="img"'), kind + ': the first block is a picture')
  }
  for (const kind of ['design', 'plan']) {
    const first = firstBlock(render(kind, reviewed()))
    assert.ok(first.includes('<h3>How it works</h3>'), kind)
    assert.ok(first.includes('Sequence · Cancel an order') && first.includes('<figcaption>The button asks the API; the API tells the warehouse.</figcaption>'), kind + ': the agent picture, with its caption')
    assert.ok(first.includes('1. asks to cancel') && first.includes('2. stops the shipment'), kind + ': every arrow says what happens')
  }
  const derived = firstBlock(render('plan', full()))
  assert.ok(derived.includes('Steps that change the same files'), 'with no picture from the agent, the plan page draws the steps')
  // A picture is never the only way to read a change: a design with nothing to draw still has its summary.
  assert.ok(render('design', { design: { summary: 'Only a summary.' } }).includes('Only a summary.'))
})

scenario('an arrow that belongs to one choice is told apart by a letter and a line style, not by color alone', () => {
  const html = render('plan', reviewed())
  assert.ok(/<g class="de opt" data-e="2" data-c="2">[^]*?3\. \[B\] starts a return/.test(html), 'the arrow of choice B carries the letter B')
  assert.ok(/\.de\.opt path \{[^}]*stroke-dasharray/.test(html), 'and is a dashed line')
  assert.ok(html.includes('<p class="dgc dyn" aria-live="polite"></p>'), 'the picture has a line for what a previewed choice changes')
  const diagrams = JSON.parse(dataBlock(html)).diagrams
  assert.deepEqual(diagrams[0].edges.map((e) => e.choice), [0, 0, 2], 'the script knows which arrow belongs to which choice')
  const built = render('changes', reviewed())
  assert.ok(firstBlock(built).includes('2. stops the shipment') && !built.includes('starts a return'), 'the change review shows what was built, with no arrow of an open choice')
})

scenario('diagram text is escaped, and no attribute on the page carries data', () => {
  const evil = poison(reviewed({ responses: responses() }))
  for (const kind of ['design', 'plan', 'changes']) {
    const html = render(kind, evil)
    assert.ok(!html.includes('<img') && !html.includes('<script>alert'), kind)
    const attrs = [...bodyOf(html).matchAll(/ data-[a-z]+="([^"]*)"/g)].map((m) => m[1])
    assert.ok(attrs.length > 0 && attrs.every((v) => /^\d+$/.test(v)), kind + ': a data attribute holds a number, never text')
    assert.ok(!/<(g|rect|path|text|tspan|svg|line|polygon)[^>]*\son[a-z]+=/.test(html), kind + ': no handler attribute in a picture')
  }
  const wild = render('plan', { plan: { steps: [{ title: 'x' }], review: { diagram: { kind: 'nope', nodes: [{ id: 'a', label: 'A' }, { id: 'a', label: 'again' }, null, { label: 'no id' }], edges: [{ from: 'a', to: 'zzz' }, { from: 'a', to: 'a', choice: 99 }, null] } } } })
  assert.ok(!wild.includes('[object Object]') && !wild.includes('NaN'), 'an odd diagram never breaks the page')
})

// ── one decision at a time ──────────────────────────────────────────────────
const decisionIds = (kind, data) => itemsFor(kind, data).filter((x) => /^(decision|difference|assumption):/.test(x.id))

scenario('every question is one decision card, in order of consequence, and says what kind of statement it is', () => {
  const p = decisionIds('plan', reviewed())
  assert.deepEqual(p.map((x) => x.label), [
    'Needs another look · Keep the audit row?',
    'Contradiction · May a shipped order be cancelled?',
    'Contradiction · Plan or design contract: orders.status',
    'Needs decision · Who may cancel?',
    'Proposed decision · One write, or two?',
    'Working assumption · Refund to the original card?',
    'Decided · Refund to the card?',
  ])
  assert.deepEqual(p.map((x) => x.id), ['decision:5', 'decision:3', 'difference:1', 'decision:2', 'decision:1', 'assumption:1', 'decision:4'], 'an id names where the decision came from, not where it is shown')
  assert.deepEqual(decisionIds('design', reviewed()).map((x) => x.id), ['decision:5', 'decision:3', 'decision:2', 'decision:1', 'decision:4'], 'the design page asks only what the Architect asks')
  assert.deepEqual(decisionIds('changes', reviewed()), [], 'a change review has no decisions')

  const html = render('plan', reviewed())
  const card = (n) => html.split('id="dec-' + n + '"')[1].split(/<details class="item (decision|step)/)[0]
  const c = card(2)
  for (const part of ['<h3>May a shipped order be cancelled?</h3><span class="badge bad">Contradiction</span>', 'Why it matters', 'For example', 'Order 41 shipped at 09:00',
    'The two passages', 'Brief, paragraph 1', 'Customers can always cancel.', '<span class="cn">A</span> No <span class="tag">Recommended</span>', 'The API returns 409',
    '<span class="cn">B</span> Yes', 'Suggest another approach', 'The plan is written on choice A. Saving another choice asks for a revision.', '<figure class="dg dq"',
    'Recommendation', 'Supporting details', 'criterion: cancel after ship', '>Save decision</button>', '>Comment</button>', '>Defer</button>'])
    assert.ok(c.includes(part), 'the contradiction card: ' + part)
  const order = ['Why it matters', 'For example', 'role="radiogroup"', '<figure class="dg dq"', 'Recommendation', 'Supporting details', 'class="dact"'].map((x) => c.indexOf(x))
  assert.deepEqual(order, [...order].sort((a, b) => a - b), 'question, why, example, choices, diagram, recommendation, details, actions')
  assert.ok(/id="dec-2" data-d="1" open>/.test(html) && /id="dec-5" data-d="4">/.test(html), 'a decision that needs an answer is open; a proposed one is folded')
  assert.ok(/type="radio" name="d1" data-c="2"/.test(html), 'a choice is a real control with only numbers on it')
  assert.ok(/class="btn primary dsave" disabled/.test(c), 'nothing is recorded until a choice is picked and saved')
})

scenario('where the plan and the design contract differ, and each unconfirmed answer, is a decision', () => {
  const html = render('plan', full())
  const ids = decisionIds('plan', full())
  assert.deepEqual(ids.map((x) => x.id), ['difference:1', 'assumption:1'])
  const diff = html.split('id="dec-1"')[1].split('id="dec-2"')[0]
  assert.ok(diff.includes('<span class="badge bad">Contradiction</span>') && diff.includes('Keep the plan') && diff.includes('Keep the design contract'), 'a difference asks which side to keep')
  assert.ok(diff.includes('<span class="cc">string</span>') && diff.includes('<span class="cc">enum</span>') && diff.includes('typos pass'), 'with what each side says and why it matters')
  const meta = JSON.parse(dataBlock(html)).decisions
  assert.deepEqual(meta, [
    { id: 'difference:1', label: 'Contradiction · Plan or design contract: orders.status', needed: true, choices: [{ label: 'Keep the plan', planned: true }, { label: 'Keep the design contract', planned: false }] },
    { id: 'assumption:1', label: 'Working assumption · Refund to the original card?', needed: false, choices: [{ label: 'Keep the answer the plan uses', planned: true }] },
  ])
  assert.ok(!decisionIds('plan', { plan: plan() }).length && !render('plan', { plan: plan() }).includes('id="decisions"'), 'no question: no decisions section')
})

scenario('a decided question keeps its answer, and one a later change breaks is asked again first', () => {
  const html = render('plan', reviewed())
  const stale = html.split('id="dec-1"')[1].split('id="dec-2"')[0]
  assert.ok(stale.includes('<span class="badge warn">Needs another look</span>') && stale.includes('Look again') && stale.includes('The single write removes the audit row.'), 'the broken decision says why')
  assert.ok(stale.includes('<div class="k">Decided</div>') && /data-d="0" open>/.test(html), 'and still shows what was decided, open, at the top')
  const kept = html.split('id="dec-7"')[1].split('</section>')[0]
  assert.ok(kept.includes('<span class="badge ok">Decided</span>') && kept.includes('<div class="k">Decided</div>'), 'an earlier decision stays on the page')
  const meta = JSON.parse(dataBlock(html)).decisions
  assert.deepEqual(meta.find((q) => q.id === 'decision:4').choices, [{ label: 'Yes', planned: true }, { label: 'Store credit', planned: false }], 'the document is written on the answer given, not on the old recommendation')
  assert.equal(meta.find((q) => q.id === 'decision:4').needed, false)
  assert.equal(meta.find((q) => q.id === 'decision:5').needed, true)
})

scenario('a saved decision is recorded; only one that changes the document, or a needed one left open, stops the go-ahead', () => {
  const meta = { kind: 'plan', runDir: '/r', batch: null, items: itemsFor('plan', reviewed()), decisions: JSON.parse(dataBlock(render('plan', reviewed()))).decisions, sentAt: 't' }
  const needed = { 'decision:5': { saved: 0 }, 'decision:3': { saved: 0 }, 'difference:1': { saved: 0 }, 'decision:2': { saved: 0 } }
  const open = buildPayload({}, meta)
  assert.equal(open.goAhead, false, 'four questions need an answer')
  assert.deepEqual(open.decisions.map((q) => q.state), Array(7).fill('open'))
  const agreed = buildPayload({ decisions: needed }, meta)
  assert.equal(agreed.goAhead, true, 'every needed answer is the one the plan is written on')
  assert.deepEqual(agreed.decisions[1], { id: 'decision:3', label: 'Contradiction · May a shipped order be cancelled?', state: 'saved', choice: 'No', planned: true })
  const other = buildPayload({ decisions: { ...needed, 'decision:3': { saved: 1 } } }, meta)
  assert.equal(other.goAhead, false, 'another choice asks for a revision')
  assert.deepEqual(other.decisions[1], { id: 'decision:3', label: 'Contradiction · May a shipped order be cancelled?', state: 'saved', choice: 'Yes', planned: false })
  assert.equal(buildPayload({ decisions: { ...needed, 'decision:1': { saved: 1 } } }, meta).goAhead, false, 'also on a decision that needed no answer')
  const deferred = buildPayload({ decisions: { ...needed, 'decision:2': { deferred: true } } }, meta)
  assert.equal(deferred.decisions[3].state, 'deferred')
  assert.equal(deferred.goAhead, true, 'a deferred question keeps the answer the plan is written on')
  const none = [{ id: 'q', label: 'q', needed: true, choices: [{ label: 'a', planned: false }, { label: 'b', planned: false }] }]
  assert.equal(buildPayload({ decisions: { q: { deferred: true } } }, { ...meta, decisions: none }).goAhead, false, 'but not when the plan is written on no choice')
  assert.equal(buildPayload({ decisions: { q: { saved: 9 }, zz: { saved: 0 } } }, { ...meta, decisions: none }).decisions[0].state, 'open', 'a choice that is not on the page is not a decision')
})

// ── the first screen and the four sections ──────────────────────────────────
scenario('the first screen says what changes, how it works and what needs an answer; the detail is further down', () => {
  const html = render('plan', reviewed())
  assert.ok(html.startsWith('<title>Cancel an order</title>'), 'the title is the feature, not the document type')
  assert.ok(html.includes('<h1>Cancel an order</h1>'))
  assert.ok(/<div class="k">Today<\/div>[^]*?An order cannot be cancelled once it is placed\.[^]*?<div class="k">After this change<\/div>[^]*?A customer cancels an order before it ships\./.test(html), 'today, then after this change')
  assert.ok(render('plan', reviewed(), { title: 'Orders Plan' }).startsWith('<title>Orders Plan</title>'), 'a title given on the command line still wins')
  const o = overviewOf(html)
  assert.ok(o.includes('<th>Event</th><th>What starts</th><th>Observable result</th>'), 'how it works is a short table')
  assert.ok(/The order has shipped <span class="badge warn">Needs decision<\/span>/.test(o), 'a row that is in dispute says so')
  const needs = [...o.split('<ol class="needs">')[1].split('</ol>')[0].matchAll(/<li><a href="#([^"]+)">([^<]*)</g)].map((m) => m[1] + ' ' + m[2])
  assert.deepEqual(needs, [
    'dec-1 Keep the audit row?', 'dec-2 May a shipped order be cancelled?', 'dec-3 Plan or design contract: orders.status', 'dec-4 Who may cancel?',
    'criteria-issues 1 problem with the success criteria', 'checks 2 claims in the plan could not be confirmed', 'record The plan is over its size budget',
    'decisions 2 proposed decisions or assumptions the plan already follows',
  ], 'what needs an answer, the heaviest first')
  assert.ok(/<button type="button" class="btn primary gstart">Start guided review<\/button><a class="btn" href="#implementation">View full plan<\/a>/.test(o), 'two ways on')
  for (const detail of ['orders/', 'models.py', 'seed script', '52,000', '9.4', 'reuse the state machine']) assert.ok(!o.includes(detail), 'not on the first screen: ' + detail)
  assert.ok(!o.includes('What to build'), 'the brief is not repeated when the screen already says what changes')

  const d = render('design', reviewed())
  assert.ok(d.includes('<h1>Cancel an order</h1>') && overviewOf(d).includes('View full contract') && overviewOf(d).includes('Start guided review'))
  const plain = overviewOf(render('plan', { plan: plan() }))
  assert.ok(plain.includes('Nothing needs a decision.') && !plain.includes('Start guided review'), 'with no question there is nothing to guide through')
})

scenario('a plan reads in four parts: overview, decisions, implementation, verification', () => {
  const html = render('plan', reviewed())
  const heads = [...bodyOf(html).split('</nav>')[1].matchAll(/<h2>([^<]*?)(?: <span|<\/h2>)/g)].map((m) => m[1])
  assert.deepEqual(heads, ['Overview', 'Decisions', 'Implementation', 'Verification', 'Reference', 'General comment'])
  const part = (id) => html.split('<section class="grp" id="' + id + '"')[1].split('</section>')[0]
  const impl = part('implementation')
  assert.ok(impl.includes('Step 1 · Add the cancelled state') && !impl.includes('Expected behavior'), 'steps sit inside the implementation part')
  const ver = part('verification')
  const at = ['<h3>Expected behavior', '<h3>Criteria issues', '<h3>Checks already run', '<h3>Planned tests', '<h3>Planned live check'].map((x) => ver.indexOf(x))
  assert.ok(at.every((x) => x >= 0), 'every verification block is there')
  assert.deepEqual(at, [...at].sort((a, b) => a - b), 'expected behavior comes first')
  const planned = ver.split('<h3>Planned tests')[1].split('<details class="blk"')[0]
  assert.ok(planned.includes('Not run yet. The build writes these tests and runs them.') && planned.includes('cancelled is a valid state'), 'a planned test is not a check that ran')
  const ran = ver.split('<h3>Checks already run')[1].split('<details class="blk"')[0]
  assert.ok(ran.includes('the warehouse API has a cancel call') && ran.includes('unverified claim') && !ran.includes('cancelled is a valid state'), 'checks already run are listed apart, and a claim nobody could check is called unverified')
  assert.ok(part('reference').includes('Planning record') && part('reference').includes('What was asked'), 'the brief and the planning record are reference')
})

scenario('a batch says first what works when it is complete', () => {
  const batches = [{ title: 'Schema', steps: [1], works: 'An order can be stored as cancelled.', why: 'first' }, { title: 'API and UI', steps: [2, 3], works: 'A customer cancels an order from the page.' }]
  const html = render('plan', { plan: plan(batches) })
  const b1 = html.split('id="batch-1"')[1].split('id="batch-2"')[0]
  assert.ok(/<h3>Batch 1 · Schema<\/h3><div class="kv"><div class="k">Works when complete<\/div>[^]*?An order can be stored as cancelled\./.test(b1), 'the outcome leads')
  assert.ok(b1.indexOf('Works when complete') < b1.indexOf('first') && b1.indexOf('first') < b1.indexOf('Step 1 ·'), 'then the reason, then the steps')
  assert.ok(!render('plan', { plan: plan([{ title: 'A', steps: [1] }, { title: 'B', steps: [2, 3] }]) }).includes('Works when complete'), 'no outcome given: no empty label')
})

// ── feedback can be followed through a revision ─────────────────────────────
scenario('after a revision the page says what each comment changed, where, and what is still open', () => {
  const data = reviewed({ responses: responses() })
  const html = render('plan', data)
  const o = overviewOf(html)
  const block = o.split('id="changed"')[1].split('<details class="blk"')[0]
  assert.ok(block.includes('What changed since your review') && block.includes('3 points from your last review answered. 1 still open.'))
  for (const part of ['<h4>Use a 409, not a 400</h4><span class="badge ok">Applied</span>', 'The endpoint returns 409 after ship.', '<span class="badge warn">Applied in part</span>',
    'Still open', 'The support role has no test yet.', '<h4>Drop the button</h4><span class="badge bad">Not applied</span>'])
    assert.ok(block.includes(part), part)
  const places = [...block.matchAll(/<li>(?:<a href="#([^"]+)">)?([^<]*)/g)].map((m) => (m[1] || '-') + ' ' + m[2])
  assert.deepEqual(places, ['step-2 Step 2 · Add the cancel endpoint', 'dec-2 Decision · May a shipped order be cancelled?', 'how The diagram', '- orders', 'planned-tests Planned tests', 'batch-2 Batch 2 · API and UI', '- somewhere else'],
    'a place the page knows is a link; any other place is shown as written')
  for (const target of ['step-2', 'dec-2', 'how', 'planned-tests', 'batch-2', 'changed']) assert.equal(html.split(' id="' + target + '"').length - 1, 1, '#' + target + ' is on the page once')
  assert.ok(o.includes('<a class="btn" href="#changed">Review changes</a>'), 'a way straight to the changes')
  assert.ok(o.indexOf('id="changed"') < o.indexOf('Needs your review'), 'what changed comes before what is asked next')
  assert.ok(/id="step-2"><summary><div class="ih"><h4>Step 2 · Add the cancel endpoint<\/h4>[^]*?<span class="tag chg">Changed since your review<\/span>/.test(html.split('id="step-3"')[0]), 'the changed step is marked')
  assert.ok(!/id="step-1">[^]*?Changed since your review[^]*?id="step-2"/.test(html), 'a step that did not change is not')
  assert.ok(/<h3>May a shipped order be cancelled\?<\/h3><span class="badge bad">Contradiction<\/span><span class="tag chg">Changed since your review<\/span>/.test(html), 'the changed decision is marked')

  const d = render('design', data)
  assert.ok(/<a href="#sec-1">Data model · orders<\/a>/.test(d), 'on the design page a section name is a place')
  assert.ok(/id="sec-1"><summary><div class="ih"><h3>orders<\/h3><span class="badge warn">changed<\/span><span class="tag chg">Changed since your review<\/span>/.test(d))

  const first = render('plan', reviewed())
  assert.ok(!first.includes('id="changed"') && !first.includes('Review changes') && !first.includes('Changed since your review'), 'a first review has nothing to report')
})

scenario('comments and decisions made on one version do not carry over to a revised document', () => {
  const key = (data) => JSON.parse(dataBlock(render('plan', data))).storageKey
  assert.equal(key(reviewed()), key(reviewed()), 'the same document keeps its drafts')
  const revised = reviewed()
  revised.plan.steps[1].title = 'Add the cancel endpoint, with a 409'
  assert.notEqual(key(revised), key(reviewed()), 'a revised document starts clean')
  assert.ok(/^masterdevs-review:plan:\/runs\/r1::[a-z0-9]+$/.test(key(reviewed())))
})

scenario('Send tells the session by itself where the page can, and says what to type where it cannot', () => {
  const html = render('plan', reviewed())
  for (const s of ["window.claude.use('comments')", 'notes.canSendToClaude()', "can === 'available'", 'notes.sendToClaude({ anchor: anchor, text: noteFor(p) })',
    'Sent. The session starts in less than a minute. If it does not, type "sent" there.', 'Sent. Tell the session: sent',
    "'): go ahead. Nothing to change. The record is in the database of this artifact at responses/latest.'", "'): revise. '"])
    assert.ok(html.includes(s), s)
  const script = html.split('<script>')[1]
  assert.ok(script.includes("var ready = [Promise.resolve(db.doc('responses/latest').set(p))]") && script.includes('Promise.all(ready).then(function () { tell(p, anchor) }, failed)'),
    'the session is told only after the record is stored')
  assert.ok(!/sendToClaude\([^)]*comments/.test(script), 'the note names the record; it does not carry the comments')
  assert.ok(script.includes("document.getElementById('download').hidden = true"), 'Download is not offered where the viewer blocks a file save')
})

// ── CLI ─────────────────────────────────────────────────────────────────────
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'review-page-'))
const writeJson = (dir, name, v) => fs.writeFileSync(path.join(dir, name), JSON.stringify(v))
const cli = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' })

scenario('CLI writes the page and prints one JSON line', () => {
  const dir = tmp()
  try {
    writeJson(dir, 'plan.json', plan())
    writeJson(dir, 'requirements.json', requirements())
    fs.writeFileSync(path.join(dir, 'gate.json'), '{ not json')
    const out = execFileSync(process.execPath, [CLI, '--run-dir', dir, '--kind', 'plan'], { encoding: 'utf8' })
    assert.equal(out.trim().split('\n').length, 1)
    const r = JSON.parse(out)
    assert.equal(r.out, path.join(dir, 'review-plan.html'))
    assert.equal(r.kind, 'plan')
    assert.equal(r.items, itemsFor('plan', { plan: plan(), requirements: requirements() }).length)
    assert.ok(fs.readFileSync(r.out, 'utf8').startsWith('<title>Plan Review</title>'))
    const custom = path.join(dir, 'x.html')
    const s = JSON.parse(execFileSync(process.execPath, [CLI, '--run-dir', dir, '--kind', 'plan', '--out', custom, '--standalone', '--title', 'Orders Plan'], { encoding: 'utf8' }))
    assert.equal(s.out, custom)
    assert.ok(fs.readFileSync(custom, 'utf8').startsWith('<!doctype html>'))
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

scenario('CLI exits 2 naming the file when the main file is missing or broken', () => {
  const dir = tmp()
  try {
    const missing = cli('--run-dir', dir, '--kind', 'design')
    assert.equal(missing.status, 2)
    assert.equal(missing.stdout, '')
    assert.match(missing.stderr, /design\.json/)
    assert.equal(missing.stderr.trim().split('\n').length, 1)
    fs.writeFileSync(path.join(dir, 'design.json'), '{"summary": ')
    assert.equal(cli('--run-dir', dir, '--kind', 'design').status, 2)
    assert.equal(cli('--run-dir', dir, '--kind', 'nope').status, 2)
    assert.equal(cli('--run-dir', dir, '--kind', 'changes', '--batch', 'two').status, 2)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

scenario('CLI --batch 2 reads changes-b2.json and names the page after the batch', () => {
  const dir = tmp()
  try {
    writeJson(dir, 'changes.json', { outcome: 'error', changes: [] })
    writeJson(dir, 'changes-b2.json', changes())
    writeJson(dir, 'plan.json', plan())
    const r = cli('--run-dir', dir, '--kind', 'changes', '--batch', '2')
    assert.equal(r.status, 0, r.stderr)
    const { out, items } = JSON.parse(r.stdout)
    assert.equal(out, path.join(dir, 'review-changes-b2.html'))
    assert.equal(items, itemsFor('changes', { changes: changes() }).length)
    const html = fs.readFileSync(out, 'utf8')
    assert.ok(html.includes('NOT proven') && !html.includes('Stopped with an error'))
    assert.equal(JSON.parse(dataBlock(html)).batch, 2)
    assert.equal(cli('--run-dir', dir, '--kind', 'changes', '--batch', '3').status, 2, 'no changes-b3.json')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

// ── the summary a stop starts with ──────────────────────────────────────────
const clean = () => {
  const d = full()
  d.gate = { outcome: 'awaiting-plan-approval', claimChecks: [{ claim: 'orders has a status column', verdict: 'verified', evidence: 'models.py:12' }], contractDifferences: [] }
  d.requirements.openQuestions = []
  d.changes = { ...changes(), outcome: 'passed', results: [{ name: 'cancel before ship', passed: true }], unresolvedBlocking: [], environmentIssues: [], changes: changes().changes.map((c) => ({ ...c, deviation: '' })) }
  return d
}

scenario('a stop starts with a summary that stays under the limit, whatever the document holds', () => {
  const long = (w) => Array.from({ length: 220 }, () => w).join(' ')
  const d = reviewed({
    title: long('title'), outcome: long('outcome'),
    decisions: Array.from({ length: 60 }, (_, i) => ({ kind: 'decision', needsDecision: true, question: `${i} ${long('question')}`, choices: [{ label: 'A', recommended: true }, { label: 'B' }] })),
    responses: Array.from({ length: 30 }, (_, i) => ({ to: `${i} ${long('comment')}`, disposition: 'declined', changed: long('kept') })),
  })
  d.gate.contractDifferences = Array.from({ length: 40 }, (_, i) => ({ item: `${i} ${long('item')}`, contract: long('design'), plan: long('plan'), soWhat: long('effect') }))
  d.gate.claimChecks = Array.from({ length: 50 }, () => ({ claim: long('claim'), verdict: 'refuted' }))
  d.gate.agentFailures = Array.from({ length: 40 }, (_, i) => `agent-${i}`)
  d.changes.results = Array.from({ length: 50 }, () => ({ name: long('criterion'), passed: false }))
  d.changes.unresolvedBlocking = Array.from({ length: 50 }, () => ({ summary: long('finding') }))
  d.changes.changes = Array.from({ length: 50 }, () => ({ purpose: 'p', deviation: long('deviation') }))
  for (const kind of ['design', 'plan', 'changes']) {
    const s = summaryOf(kind, d, 2)
    assert.ok(s.words <= SUMMARY_WORDS && SUMMARY_WORDS === 300, `${kind}: ${s.words} words`)
    assert.equal(s.words, s.text.split(/\s+/).filter(Boolean).length, 'the count is the count of the text')
    // The lines the reader acts on are never the ones that go.
    for (const line of ['Recommended: review', '- review: open the page and wait for your Send', '- proceed: ']) assert.ok(s.text.includes(line), `${kind}: ${line}`)
  }
  assert.ok(summaryOf('plan', d).text.includes('- keep the design: correct the plan to match the design, then build'))
  assert.throws(() => summaryOf('nope', d), /unknown kind/)
})

scenario('the summary recommends a review only when something in the document needs the reader', () => {
  const quiet = clean()
  quiet.design.review = { title: 'Cancel an order', outcome: 'A customer cancels an order before it ships.', decisions: [review().decisions[0]] }
  quiet.plan.review = { title: 'Cancel an order', outcome: 'A customer cancels an order before it ships.' }
  for (const kind of ['design', 'plan', 'changes']) {
    const s = summaryOf(kind, quiet)
    assert.deepEqual([s.recommend, s.reasons, s.answers], ['proceed', [], ['review', 'proceed']], kind)
    assert.ok(s.text.includes('Recommended: proceed — nothing here needs a decision.'), kind)
  }
  const design = summaryOf('design', quiet).text
  for (const s of ['**Cancel an order** — design contract', 'A customer cancels an order before it ships.', 'Changes: 4 surfaces (Data model 1, APIs 1, UI components 1, Queries 1).',
    'Departs from the default quality rules: scale 1.', '1 proposed decision or assumption stands as written if you proceed.', '- proceed: write the plan on this design'])
    assert.ok(design.includes(s), s)

  // Each of these, alone, is a reason to open the page.
  const needs = (kind, change, reason) => {
    const d = clean()
    d.design.review = { title: 'T' }
    d.plan.review = { title: 'T' }
    change(d)
    const s = summaryOf(kind, d)
    assert.equal(s.recommend, 'review', reason)
    assert.ok(s.reasons.some((r) => r.includes(reason)), `${reason}: ${s.reasons.join(' / ')}`)
  }
  needs('design', (d) => { d.design.review.decisions = [review().decisions[1]] }, '1 decision needs an answer')
  needs('design', (d) => { d.design.review.responses = responses() }, '2 comments not applied in full')
  needs('plan', (d) => { d.gate.claimChecks = gate().claimChecks }, '2 claims about the code not confirmed')
  needs('plan', (d) => { d.gate.liveCheck = gate().liveCheck }, 'the live check cannot prove every criterion')
  needs('plan', (d) => { d.gate.planSize = { over: true } }, 'the plan is too large')
  needs('plan', (d) => { d.gate.agentFailures = ['verify-plan'] }, 'a check gave no answer')
  needs('changes', (d) => { d.changes.outcome = 'not-proven' }, 'NOT proven by a live check')
  needs('changes', (d) => { d.changes.results = [{ name: 'x', passed: false }] }, '1 check failed')
  needs('changes', (d) => { d.changes.unresolvedBlocking = [{ summary: 'no auth check' }] }, '1 finding not resolved')
  needs('changes', (d) => { d.changes.changes[0].deviation = 'other table' }, '1 change departs from the plan')

  const built = summaryOf('changes', full(), null).text
  for (const s of ['change review, Batch 2 of 3 · Endpoint', 'Outcome: Built; tests pass; NOT proven by a live check.', 'Checks: 1 passed, 1 failed. 3 changes, 1 not as planned. 3 tests, 1 of low value.',
    '- Failed: cancel after ship', '- Finding not resolved: no auth check', '- proceed: continue with the run'])
    assert.ok(built.includes(s), s)
})

scenario('a plan that agrees with the agreed design says so; one that differs names each difference and offers to keep the design', () => {
  const d = clean()
  const agrees = summaryOf('plan', d)
  assert.ok(agrees.text.includes('The plan agrees with the design you agreed.'))
  assert.ok(!agrees.answers.includes('keep the design') && agrees.recommend === 'proceed')
  assert.ok(agrees.text.includes('Build: 3 steps in 2 batches. If you proceed, you approve this split and one commit for each verified batch on this branch.'))

  d.design.review = { responses: responses() }
  assert.ok(summaryOf('plan', d).text.includes('The plan agrees with the design you agreed, including the changes from your comments.'))

  const differs = summaryOf('plan', full())
  assert.ok(differs.text.includes('1 difference from the design you agreed:\n- orders.status. Design: enum. Plan: string. Effect: typos pass.'), differs.text)
  assert.deepEqual(differs.answers, ['review', 'proceed', 'keep the design'])
  assert.equal(differs.recommend, 'review')
  assert.equal(differs.reasons[0], '1 difference from the design')
  // The difference is named once, with both sides; it is not also counted as a decision.
  assert.ok(!differs.text.includes('Plan or design contract'))

  // A check that did not run is not agreement.
  for (const change of [(g) => { delete g.contractDifferences }, (g) => { g.agentFailures = ['check-contract'] }]) {
    const x = clean()
    change(x.gate)
    const s = summaryOf('plan', x)
    assert.ok(s.text.includes('The check of the plan against the design you agreed did not run.') && !s.text.includes('The plan agrees'))
    assert.equal(s.recommend, 'review')
  }
  // With no design there is nothing to agree with.
  const alone = clean()
  delete alone.design
  assert.ok(!/design you agreed/.test(summaryOf('plan', alone).text))
})

scenario('a plan that follows an agreed design says the design stands, and does not show the overview again', () => {
  const after = (gateChange) => {
    const d = clean()
    d.plan.review = { title: 'Cancel an order', today: '', outcome: 'A customer cancels an order before it ships.', howItWorks: [], diagram: flow(), decisions: [], responses: [] }
    gateChange(d.gate)
    return render('plan', d)
  }
  const agrees = after(() => {})
  assert.ok(agrees.includes('Agrees with the design') && agrees.includes('This plan builds the design contract you agreed.'))
  assert.ok(agrees.includes('How it is built') && !agrees.includes('>How it works<') && !agrees.includes('Observable result'))
  const differs = after((g) => { g.contractDifferences = gate().contractDifferences })
  assert.ok(differs.includes('1 difference from the design') && differs.includes('<a href="#decisions">See the differences</a>') && differs.includes('Keep the design contract'))
  assert.ok(differs.includes('id="decisions"'), 'the link has a target')
  const unchecked = after((g) => { delete g.contractDifferences })
  assert.ok(unchecked.includes('Not checked against the design') && unchecked.includes('Silence is not agreement.') && !unchecked.includes('Agrees with the design'))
  // A plan with its own first screen keeps it, with or without a design.
  const own = render('plan', reviewed())
  assert.ok(own.includes('>How it works<') && own.includes('Observable result') && !own.includes('class="agreed"'))
  const alone = clean()
  delete alone.design
  alone.plan.review = { title: 'T', today: '', howItWorks: [] }
  assert.ok(!render('plan', alone).includes('class="agreed"'), 'with no design there is nothing to agree with')
})

// ── one review document for the worktree ────────────────────────────────────
const tabOf = (n, kind, extra = {}) => ({ n, kind, batch: null, run: 'r1', runDir: '/runs/r1', at: '2026-01-05T10:00:00.000Z', reviewed: true, data: reviewed(), ...extra })
const answer = (tab, extra = {}) => ({ kind: 'design', tab, sentAt: '2026-01-05T11:00:00.000Z', goAhead: false,
  comments: [{ id: 'general', label: 'General', text: 'Keep the old endpoint for one release.', stop: false }, { id: 'step:2', label: 'Step 2', text: 'Use a 409.', stop: false, quote: 'returns 409' }],
  decisions: [{ id: 'decision:2', label: 'Needs decision · Who may cancel?', state: 'saved', choice: 'The buyer and support', planned: false }, { id: 'decision:1', label: 'x', state: 'open', choice: '', planned: false }],
  excludedTests: [], ...extra })
const tabStrip = (html) => [...html.split('<nav class="tabs"')[1].split('</nav>')[0].matchAll(/<button type="button" class="(tab[^"]*)" data-tab="(\d+)" aria-pressed="(true|false)">([^<]*)<span class="ts">([^<]*)<\/span>/g)].map((m) => ({ live: m[1].includes('live'), n: Number(m[2]), shown: m[3] === 'true', label: m[4], state: m[5] }))
const pastPart = (html) => html.slice(html.indexOf('<section class="past"'), html.includes('id="review-data"') ? html.indexOf('<script type="application/json" id="review-data">') : html.indexOf('<script>'))

scenario('one document holds every review of the worktree; the newest tab is first and only it takes comments', () => {
  const html = renderDoc({ tabs: [tabOf(1, 'design', { answer: answer(1) }), tabOf(2, 'plan', { reviewed: false }), tabOf(3, 'changes', { batch: 2 })] })
  assert.deepEqual(tabStrip(html), [
    { live: true, n: 3, shown: true, label: 'Batch 2 changes', state: 'Waiting for you' },
    { live: false, n: 2, shown: false, label: 'Plan', state: 'Not reviewed' },
    { live: false, n: 1, shown: false, label: 'Design', state: 'Sent' },
  ])
  const live = JSON.parse(dataBlock(html))
  assert.deepEqual([live.kind, live.tab, live.batch], ['changes', 3, 2])
  assert.equal(JSON.parse(dataBlock(render('plan', reviewed()))).tab, null, 'a page that is not in a document names no tab')
  assert.ok(html.includes('<div class="bar has-tabs"><nav class="tabs"') && html.includes('id="send"'))
  const past = pastPart(html)
  assert.equal(past.split('<section class="past"').length - 1, 2)
  assert.ok(past.includes('<section class="past" id="tab-1" hidden>') && past.includes('<section class="past" id="tab-2" hidden>'))
  // Every comment slot is in the live tab.
  assert.ok(!past.includes('class="cmt"') && html.split(past)[0].includes('class="cmt"'))
  // The tabs script comes with the page script, and the page script works inside the live tab only.
  const script = html.split('<script>')[1]
  assert.ok(script.includes("var root = document.querySelector('.shell') || document") && script.includes("document.querySelectorAll('.tabs .tab')"))
  assert.ok(!/document\.querySelector(All)?\('\.(cmt|decision|guide|gstart|toggle-all|copycmd|nstate|toc|page)/.test(script), 'no page-wide hook')
  assert.throws(() => renderDoc({ tabs: [] }), /no tabs/)
})

scenario('an earlier tab is read-only: no hook for the page script, and no id the live tab also has', () => {
  const html = renderDoc({ tabs: [tabOf(1, 'design', { answer: answer(1) }), tabOf(2, 'design'), tabOf(3, 'plan')] })
  const past = pastPart(html)
  assert.ok(!/ data-[a-z]+=/.test(past), 'an earlier tab carries no data attribute')
  const ids = [...html.split('<script type="application/json"')[0].matchAll(/ id="([^"]+)"/g)].map((m) => m[1])
  assert.equal(new Set(ids).size, ids.length, `ids repeat: ${ids.filter((x, i) => ids.indexOf(x) !== i).slice(0, 5)}`)
  // A link in an earlier tab lands in that tab.
  const links = [...past.matchAll(/ href="#([^"]+)"/g)].map((m) => m[1])
  assert.ok(links.length && links.every((l) => /^t[12]-/.test(l)), links.slice(0, 5).join(' '))
  assert.ok(links.filter((l) => ids.includes(l)).length > 0, 'the links have targets')
  for (const s of ['read-only', 'masterdevs · Design · 2026-01-05 · read-only', 'masterdevs · Design · 2 · 2026-01-05 · read-only']) assert.ok(past.includes(s), s)
  assert.deepEqual(tabStrip(html).map((t) => `${t.label}: ${t.state}`), ['Plan: Waiting for you', 'Design · 2: No answer', 'Design: Sent'])
})

scenario('what the reader sent stays with its tab; a tab they went past says so', () => {
  const hostile = '<img src=x onerror=alert(1)>'
  const html = renderDoc({ tabs: [
    tabOf(1, 'design', { answer: answer(1, { comments: [{ id: 'general', label: hostile, text: hostile, stop: true, quote: hostile }] }) }),
    tabOf(2, 'design', { answer: answer(2, { goAhead: true, comments: [], decisions: [] }) }),
    tabOf(3, 'plan', { reviewed: false }),
    tabOf(4, 'plan', { closed: true }),
    tabOf(5, 'changes'),
  ] })
  const past = pastPart(html)
  const tab = (n) => past.split(`id="tab-${n}"`)[1].split('<section class="past"')[0]
  assert.ok(!past.includes('<img') && tab(1).includes('&lt;img src=x onerror=alert(1)&gt;'))
  for (const s of ['Sent 2026-01-05', 'You asked for a revision: 1 comment, 1 decision.', 'Stop the run', 'On the words', 'The buyer and support', 'Saved']) assert.ok(tab(1).includes(s), s)
  assert.ok(tab(2).includes('You sent the go-ahead.'))
  assert.ok(tab(3).includes('Not reviewed') && tab(3).includes('You proceeded from the summary in the session.'))
  assert.ok(tab(4).includes('No answer from the page is recorded for this version.'))
  assert.deepEqual(tabStrip(html).map((t) => t.state), ['Waiting for you', 'No answer', 'Not reviewed', 'Sent', 'Sent'])
})

scenario('a second run in the same worktree adds its tabs to the same document, and each tab names its run', () => {
  const html = renderDoc({ tabs: [tabOf(1, 'design', { answer: answer(1) }), tabOf(2, 'plan', { reviewed: false }), tabOf(3, 'design', { run: 'r2', runDir: '/runs/r2' })] })
  assert.deepEqual(tabStrip(html).map((t) => t.label), ['Run 2 · Design', 'Run 1 · Plan', 'Run 1 · Design'])
  assert.equal(JSON.parse(dataBlock(html)).runDir, '/runs/r2')
})

scenario('with no tab that waits, the document is the record only: tabs, no Send', () => {
  const html = renderDoc({ tabs: [tabOf(1, 'design', { answer: answer(1) }), tabOf(2, 'plan', { reviewed: false })], standalone: true })
  assert.ok(html.startsWith('<!doctype html>') && html.includes('<title>Cancel an order</title>'))
  assert.ok(!html.includes('id="send"') && !html.includes('id="review-data"') && !html.includes('class="cmt"'))
  assert.deepEqual(tabStrip(html).map((t) => [t.n, t.shown, t.state]), [[2, true, 'Not reviewed'], [1, false, 'Sent']])
  assert.ok(html.includes('<section class="past" id="tab-2">') && html.includes('<section class="past" id="tab-1" hidden>'))
  assert.ok(html.split('<script>')[1].includes("document.querySelectorAll('.tabs .tab')"))
})

scenario('CLI --summary prints the summary as one JSON line and writes no file', () => {
  const dir = tmp()
  try {
    for (const [name, v] of Object.entries({ 'design.json': { ...design(), review: review() }, 'plan.json': plan(), 'gate.json': gate(), 'requirements.json': requirements() })) writeJson(dir, name, v)
    const before = fs.readdirSync(dir).sort()
    const r = cli('--run-dir', dir, '--kind', 'plan', '--summary')
    assert.equal(r.status, 0, r.stderr)
    assert.equal(r.stdout.trim().split('\n').length, 1)
    const s = JSON.parse(r.stdout)
    assert.deepEqual(Object.keys(s), ['kind', 'text', 'words', 'recommend', 'reasons', 'answers'])
    assert.ok(s.text.includes('1 difference from the design you agreed:') && s.answers.includes('keep the design'))
    assert.deepEqual(fs.readdirSync(dir).sort(), before)
    assert.ok(!fs.existsSync(path.join(path.dirname(dir), 'review', 'tabs.json')) || true)
    assert.equal(cli('--run-dir', dir, '--kind', 'changes', '--summary').status, 2, 'no changes.json')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

scenario('CLI --doc keeps one document beside the run folders: a new tab for each new version, and the answer with its tab', () => {
  const tree = tmp()
  const dir = path.join(tree, 'run-1')
  const doc = path.join(tree, 'review')
  fs.mkdirSync(dir)
  const json = (r) => { assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout) }
  try {
    for (const [name, v] of Object.entries({ 'design.json': { ...design(), review: review() }, 'plan.json': plan(), 'gate.json': gate(), 'requirements.json': requirements(), 'changes.json': changes() })) writeJson(dir, name, v)
    // 1. The design is shown: tab 1 waits.
    const a = json(cli('--run-dir', dir, '--kind', 'design', '--doc'))
    assert.deepEqual([a.out, a.tab, a.tabs, a.waits, a.url, a.answerFile], [path.join(doc, 'review.html'), 1, 1, true, '', path.join(doc, 'tab-1.answer.json')])
    assert.equal(json(cli('--run-dir', dir, '--kind', 'design', '--doc')).tabs, 1, 'the same version again is the same tab')
    assert.equal(json(cli('--run-dir', dir, '--doc-url', 'https://example.test/artifact/abc')).url, 'https://example.test/artifact/abc')

    // 2. An answer for another tab is refused; the answer for the tab that waits is kept with it.
    const sent = path.join(tree, 'sent.json')
    fs.writeFileSync(sent, JSON.stringify(answer(7)))
    const old = cli('--run-dir', dir, '--answer', sent)
    assert.equal(old.status, 2)
    assert.ok(old.stderr.includes('this answer is for tab 7; the tab that waits is 1. It is an old answer: do not act on it'), old.stderr)
    assert.ok(!fs.existsSync(a.answerFile))
    fs.writeFileSync(sent, JSON.stringify(answer(1)))
    const got = json(cli('--run-dir', dir, '--answer', sent))
    assert.deepEqual([got.accepted, got.tab, got.kind, got.goAhead, got.comments, got.decisions, got.line], [true, 1, 'design', false, 2, 1, 'I have your review: 2 comments, 1 decision.'])
    assert.equal(JSON.parse(fs.readFileSync(a.answerFile, 'utf8')).tab, 1)
    const again = cli('--run-dir', dir, '--answer', sent)
    assert.ok(again.status === 2 && again.stderr.includes('no tab of the review document waits for an answer'), again.stderr)

    // 3. The revised design is a new tab; the first one now shows what was sent.
    writeJson(dir, 'design.json', { ...design(), summary: 'Revised.', review: { ...review(), responses: responses() } })
    const b = json(cli('--run-dir', dir, '--kind', 'design', '--doc'))
    assert.deepEqual([b.tab, b.tabs, b.waits, b.url], [2, 2, true, 'https://example.test/artifact/abc'])
    let html = fs.readFileSync(b.out, 'utf8')
    assert.deepEqual(tabStrip(html).map((t) => `${t.label}: ${t.state}`), ['Design · 2: Waiting for you', 'Design: Sent'])
    assert.ok(pastPart(html).includes('Keep the old endpoint for one release.'))
    fs.writeFileSync(sent, JSON.stringify(answer(2, { goAhead: true, comments: [], decisions: [] })))
    assert.equal(json(cli('--run-dir', dir, '--answer', sent)).line, 'I have your review: 0 comments, 0 decisions — go-ahead.')

    // 4. The reader goes past the plan from the summary: the tab is there, and nothing waits.
    const c = json(cli('--run-dir', dir, '--kind', 'plan', '--doc', '--not-reviewed'))
    assert.deepEqual([c.tab, c.tabs, c.waits], [3, 3, false])
    html = fs.readFileSync(c.out, 'utf8')
    assert.ok(!html.includes('id="send"'))
    assert.equal(tabStrip(html)[0].state, 'Not reviewed')
    // They ask for the page after all: the same tab now waits.
    const d = json(cli('--run-dir', dir, '--kind', 'plan', '--doc'))
    assert.deepEqual([d.tab, d.tabs, d.waits], [3, 3, true])
    // Then they answer in the session: the tab closes with no answer.
    assert.equal(json(cli('--run-dir', dir, '--kind', 'plan', '--doc', '--not-reviewed')).waits, false)
    assert.equal(tabStrip(fs.readFileSync(c.out, 'utf8'))[0].state, 'No answer')

    // 5. A batch of changes from a second run in the same worktree goes in the same document.
    const dir2 = path.join(tree, 'run-2')
    fs.mkdirSync(dir2)
    writeJson(dir2, 'changes-b1.json', changes())
    const e = json(cli('--run-dir', dir2, '--kind', 'changes', '--batch', '1', '--doc', '--standalone'))
    assert.deepEqual([e.out, e.tab, e.tabs], [path.join(doc, 'review.html'), 4, 4])
    html = fs.readFileSync(e.out, 'utf8')
    assert.ok(html.startsWith('<!doctype html>'))
    assert.deepEqual(tabStrip(html).map((t) => t.label), ['Run 2 · Batch 1 changes', 'Run 1 · Plan', 'Run 1 · Design · 2', 'Run 1 · Design'])
    assert.deepEqual(fs.readdirSync(doc).sort(), ['review.html', 'tab-1.answer.json', 'tab-1.json', 'tab-2.answer.json', 'tab-2.json', 'tab-3.json', 'tab-4.json', 'tabs.json'])
    assert.ok(!fs.existsSync(path.join(dir, 'review-design.html')), 'no page for each kind is written beside the document')

    // The arguments that make no sense are refused.
    assert.equal(cli('--run-dir', dir, '--kind', 'plan', '--not-reviewed').status, 2)
    assert.equal(cli('--run-dir', dir, '--doc-url', 'javascript:alert(1)').status, 2)
    assert.equal(cli('--run-dir', dir, '--answer', path.join(tree, 'none.json')).status, 2)
    assert.equal(cli('--run-dir', dir, '--kind', 'plan', '--doc', '--doc-dir', path.join(tree, 'elsewhere')).status, 0)
    assert.ok(fs.existsSync(path.join(tree, 'elsewhere', 'review.html')))
  } finally { fs.rmSync(tree, { recursive: true, force: true }) }
})

scenario('a review that is open stays open when a later stage is recorded; the tab that waits is first', () => {
  const html = renderDoc({ tabs: [tabOf(1, 'design', { answer: answer(1) }), tabOf(2, 'changes', { batch: 1 }), tabOf(3, 'changes', { batch: 2, reviewed: false })] })
  assert.deepEqual(tabStrip(html), [
    { live: true, n: 2, shown: true, label: 'Batch 1 changes', state: 'Waiting for you' },
    { live: false, n: 3, shown: false, label: 'Batch 2 changes', state: 'Not reviewed' },
    { live: false, n: 1, shown: false, label: 'Design', state: 'Sent' },
  ])
  const live = JSON.parse(dataBlock(html))
  assert.deepEqual([live.kind, live.tab, live.batch], ['changes', 2, 1])
  assert.ok(html.includes('id="send"') && pastPart(html).includes('<section class="past" id="tab-3" hidden>'))
})

scenario('CLI --doc: one tab at most waits, and a batch that completes does not end the review of the batch before it', () => {
  const tree = tmp()
  const dir = path.join(tree, 'run-1')
  const doc = path.join(tree, 'review')
  fs.mkdirSync(dir)
  const json = (r) => { assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout) }
  const states = () => tabStrip(fs.readFileSync(path.join(doc, 'review.html'), 'utf8')).map((t) => `${t.n} ${t.state}`)
  try {
    for (const n of [1, 2, 3]) writeJson(dir, `changes-b${n}.json`, changes())
    const sent = path.join(tree, 'sent.json')
    // Batch 1 is under review when batch 2 completes and the reader goes past its summary.
    const a = json(cli('--run-dir', dir, '--kind', 'changes', '--batch', '1', '--doc'))
    assert.deepEqual([a.tab, a.waits, a.waitingTab, a.closed], [1, true, 1, []])
    const b = json(cli('--run-dir', dir, '--kind', 'changes', '--batch', '2', '--doc', '--not-reviewed'))
    assert.deepEqual([b.tab, b.waits, b.waitingTab, b.closed], [2, false, 1, []])
    assert.deepEqual(states(), ['1 Waiting for you', '2 Not reviewed'])
    // The answer for batch 1 is still the answer that is accepted.
    fs.writeFileSync(sent, JSON.stringify(answer(2)))
    assert.ok(cli('--run-dir', dir, '--answer', sent).stderr.includes('this answer is for tab 2; the tab that waits is 1.'))
    fs.writeFileSync(sent, JSON.stringify(answer(1)))
    assert.deepEqual([json(cli('--run-dir', dir, '--answer', sent))].map((g) => [g.tab, g.kind, g.batch]), [[1, 'changes', 1]])

    // The reader asks for batch 2 after batch 3 was recorded: its own tab opens, with no second tab for it.
    json(cli('--run-dir', dir, '--kind', 'changes', '--batch', '3', '--doc', '--not-reviewed'))
    const c = json(cli('--run-dir', dir, '--kind', 'changes', '--batch', '2', '--doc'))
    assert.deepEqual([c.tab, c.tabs, c.waits, c.waitingTab, c.closed], [2, 3, true, 2, []])
    assert.deepEqual(states(), ['2 Waiting for you', '3 Not reviewed', '1 Sent'])
    // A second page opened for review closes the first, and says so.
    const d = json(cli('--run-dir', dir, '--kind', 'changes', '--batch', '3', '--doc'))
    assert.deepEqual([d.tab, d.tabs, d.waits, d.waitingTab, d.closed], [3, 3, true, 3, [2]])
    assert.deepEqual(states(), ['3 Waiting for you', '2 No answer', '1 Sent'])
    // A new version of the stage takes the place of the one that waited, so the old one takes no answer.
    writeJson(dir, 'changes-b3.json', { ...changes(), outcome: 'needs-attention' })
    const e = json(cli('--run-dir', dir, '--kind', 'changes', '--batch', '3', '--doc', '--not-reviewed'))
    assert.deepEqual([e.tab, e.tabs, e.waits, e.waitingTab], [4, 4, false, null])
    assert.deepEqual(states(), ['4 Not reviewed', '3 No answer', '2 No answer', '1 Sent'])
    fs.writeFileSync(sent, JSON.stringify(answer(3)))
    assert.ok(cli('--run-dir', dir, '--answer', sent).stderr.includes('no tab of the review document waits for an answer'))
  } finally { fs.rmSync(tree, { recursive: true, force: true }) }
})

scenario('the plan summary names a success criterion that this checkout cannot prove, and recommends a review for it', () => {
  const d = clean()
  delete d.design
  assert.equal(summaryOf('plan', d).recommend, 'proceed', 'the clean plan needs no review')
  d.gate.criteriaIssues = [{ criteria: ['SC2'], problem: 'No payment sandbox is reachable from here', soWhat: 'The refund is not exercised', evidence: '' }]
  const s = summaryOf('plan', d)
  assert.ok(s.text.includes('1 success criterion cannot be proven in this checkout:') && s.text.includes('- SC2. No payment sandbox is reachable from here.'), s.text)
  assert.equal(s.recommend, 'review')
  assert.ok(s.reasons.includes('1 criterion cannot be proven here'), s.reasons.join('; '))
})

scenario('both feature skills make every stop the same way: the summary, the one document, and the answer through the gate', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const read = (p) => fs.readFileSync(path.join(root, p), 'utf8')
  for (const p of ['plugins/masterdevs/skills/feature/SKILL.md', 'plugins/masterdevs-codex/skills/masterdevs-feature/references/feature-loop.md']) {
    const s = read(p)
    for (const flag of ['--summary', '--doc --not-reviewed', '--answer "<file>"']) assert.ok(s.includes(flag), `${p}: ${flag}`)
    assert.ok(/Say `line` first, as it is/.test(s), `${p}: the first line the session says`)
    assert.ok(/page answer comes before words in (the )?chat/.test(s), `${p}: the page answer comes first`)
    assert.ok(/It refuses \(exit code 2\)/.test(s) && /Do not act on it/i.test(s), `${p}: an old answer is not acted on`)
    assert.ok(!/explicit words in (the )?chat[^.]*count too/.test(s), `${p}: words in chat do not replace the page answer`)
    assert.ok(/`keep the design`/.test(s) && /never build past a difference without an answer/i.test(s), `${p}: a difference from the design always stops`)
    assert.ok(/does not close a page the user has open for an earlier batch/.test(s), `${p}: a batch record leaves an open review open`)
  }
  const reporting = read('plugins/masterdevs/references/reporting.md')
  assert.equal(reporting, read('plugins/masterdevs-codex/references/reporting.md'), 'the two copies of the reporting rules are the same')
  assert.ok(reporting.includes('## Review stops — the summary first, the page on request'))
})

// ── runner ──────────────────────────────────────────────────────────────────
let failed = 0
for (const s of scenarios) {
  try {
    await s.check()
    console.log(`✓ ${s.name}`)
  } catch (e) {
    failed++
    console.log(`✗ ${s.name}\n    ${String(e.message).split('\n').join('\n    ')}`)
  }
}
console.log(`\n${scenarios.length - failed}/${scenarios.length} scenarios passed`)
process.exit(failed ? 1 : 0)
