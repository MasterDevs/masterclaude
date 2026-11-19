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

import { buildPayload, itemsFor, renderPage } from '../plugins/masterdevs/scripts/review-page.mjs'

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
  for (const s of ['Customers can cancel', 'Three steps', 'cancel before ship', 'Refund to the original card?', 'A comment on one changes it',
    'staging DB', '1 of 3 verified', 'the warehouse API has a cancel call', 'refunds are idempotent', 'no status code', 'typos pass',
    '52,000', 'over budget', 'Where the planning time went', 'Test plan', 'cancelled is a valid state', 'Design contract digest', 'Plan Review'])
    assert.ok(p.includes(s), `plan: ${s}`)
  assert.ok(!p.includes('Which warehouse API?'), 'a blocking open question is not an assumption')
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
  assert.ok(p.includes('step:3') && p.includes('assumption:1'))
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
scenario('buildPayload drops empty comments and carries verdict, stop and excluded tests', () => {
  const items = itemsFor('changes', full())
  const state = {
    verdict: 'changes',
    comments: { overview: { text: '  ' }, 'change:1': { text: ' use a 404 here ' }, general: { text: '', stop: true }, 'not-an-item': { text: 'x' } },
    excluded: ['tests/test_orders.py::mock returns mock', 'tests/test_orders.py::mock returns mock', 7],
  }
  const p = buildPayload(state, { kind: 'changes', runDir: '/runs/r1', batch: 2, items, sentAt: '2026-01-01T00:00:00.000Z' })
  assert.deepEqual(p, {
    kind: 'changes', runDir: '/runs/r1', batch: 2, sentAt: '2026-01-01T00:00:00.000Z', verdict: 'changes',
    comments: [
      { id: 'change:1', label: 'Change 1 · Cancel an order', text: 'use a 404 here', stop: false },
      { id: 'general', label: 'General comment', text: '', stop: true },
    ],
    excludedTests: ['tests/test_orders.py::mock returns mock'],
  })
  const bare = buildPayload({ verdict: 'maybe' }, {})
  assert.equal(bare.verdict, 'approve')
  assert.equal(bare.batch, null)
  assert.deepEqual(bare.comments, [])
  assert.ok(!Number.isNaN(Date.parse(bare.sentAt)))
  assert.deepEqual(buildPayload(null, null).excludedTests, [])
})

scenario('the page runs the same buildPayload source as the tests', () => {
  for (const kind of ['design', 'plan', 'changes']) assert.ok(render(kind, full()).includes(buildPayload.toString()), kind)
  // The embedded copy works with nothing from the module around it.
  const standalone = new Function(`${buildPayload.toString()}; return buildPayload`)()
  const state = { verdict: 'reject', comments: { general: { text: 'no' } }, excluded: [] }
  const meta = { kind: 'plan', runDir: '/r', batch: null, items: [{ id: 'general', label: 'General comment' }], sentAt: 't' }
  assert.deepEqual(standalone(state, meta), buildPayload(state, meta))
})

scenario('the page sends through the shared store and hides Send without it', () => {
  const html = render('changes', full())
  for (const s of ["window.claude.use('db')", "db.doc('responses/latest').set(payload())", 'Sent. Tell the session: sent', 'Copy, then paste into the session',
    'review-comments.json', 'navigator.clipboard', 'localStorage', 'Stop the run now', 'Approve with changes', 'Send to session'])
    assert.ok(html.includes(s), s)
  const script = html.split('<script>')[1]
  assert.ok(!/innerHTML/.test(script), 'the page script never uses innerHTML')
  assert.ok(!render('plan', full()).includes('class="keep"'), 'tests are only checkable on the change review')
})

// ── plan and change layout ──────────────────────────────────────────────────
scenario('plan steps group under batches only when there are two or more', () => {
  const two = render('plan', { plan: plan([{ title: 'Schema', steps: [1], why: 'first' }, { title: 'API and UI', steps: [2, 3, 3] }]) })
  assert.equal((two.match(/class="batch-group"/g) || []).length, 2)
  assert.ok(two.indexOf('Batch 1 · Schema') < two.indexOf('Step 1 · Add the cancelled state</summary>'))
  assert.equal((two.match(/Step 3 · Add the cancel button<\/summary>/g) || []).length, 1, 'a repeated step shows once')
  const leftover = render('plan', { plan: plan([{ title: 'A', steps: [1] }, { title: 'B', steps: [2] }]) })
  assert.ok(leftover.includes('Not in a batch') && leftover.includes('Step 3 · Add the cancel button</summary>'))
  for (const b of [undefined, [{ title: 'All', steps: [1, 2, 3] }]]) {
    const one = render('plan', { plan: plan(b) })
    assert.ok(!one.includes('class="batch-group"'))
    assert.equal((one.match(/<details class="step">/g) || []).length, 3)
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
