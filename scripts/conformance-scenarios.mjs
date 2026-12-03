#!/usr/bin/env node

// Fast, model-free regression checks for conformance.mjs: the approved design turned into requirements, the
// repository's rules and structural review as deterministic evidence, an evaluator's answers checked against
// that evidence, and results bound to the design and code they judged. The fixture is a small orders service
// with a cursor-paging pattern, a page-size rule, a structure extractor, and four decisions. The evaluator's
// answers are written by hand here: these scenarios test the checks around the model, not the model.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SCRIPTS = path.join(ROOT, 'plugins/masterdevs/scripts')
const SCRIPT = path.join(SCRIPTS, 'conformance.mjs')
const { validate } = await import(path.join(SCRIPTS, 'harness.mjs'))
const { requirementsOf } = await import(SCRIPT)
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'masterdevs-conformance-'))
const env = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Example', GIT_AUTHOR_EMAIL: 'example@example.com',
  GIT_COMMITTER_NAME: 'Example', GIT_COMMITTER_EMAIL: 'example@example.com',
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
}

const git = (repo, ...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: 'pipe', env }).trim()
function write(dir, files) {
  for (const [rel, body] of Object.entries(files)) {
    if (body === null) { fs.rmSync(path.join(dir, rel), { force: true }); continue }
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true })
    fs.writeFileSync(path.join(dir, rel), typeof body === 'string' ? body : JSON.stringify(body, null, 2) + '\n')
  }
}
const run = (script, cwd, ...args) => {
  const r = spawnSync(process.execPath, [script, ...args], { cwd, env, encoding: 'utf8' })
  return { status: r.status, json: (() => { try { return JSON.parse(r.stdout) } catch { return null } })(), stderr: r.stderr }
}

// The repository's own tools: an extractor for its endpoints and module imports, and a page-size rule.
const EXTRACT = String.raw`import fs from 'node:fs'
const out = { entities: [], relations: [], limitations: [] }
JSON.parse(fs.readFileSync('app/api.json', 'utf8')).forEach((e, i) => out.entities.push({ id: 'api:' + e.method + ' ' + e.path,
  kind: 'endpoint', name: e.method + ' ' + e.path, category: 'api', ref: 'app/api.json:' + (i + 2), attrs: { method: e.method, path: e.path } }))
for (const f of fs.readdirSync('src')) {
  out.entities.push({ id: 'module:src/' + f, kind: 'module', name: 'src/' + f, ref: 'src/' + f + ':1' })
  fs.readFileSync('src/' + f, 'utf8').split('\n').forEach((l, i) => {
    const m = l.match(/from '\.\/([^']+)'/)
    if (m) out.relations.push({ from: 'module:src/' + f, to: 'module:src/' + m[1], kind: 'imports', ref: 'src/' + f + ':' + (i + 1) })
  })
}
fs.writeFileSync(process.argv[2], JSON.stringify(out))
`
const MAX_PAGE = String.raw`import fs from 'node:fs'
for (const f of process.argv.slice(2)) fs.readFileSync(f, 'utf8').split('\n').forEach((l, i) => {
  const m = l.match(/pageSize: (\d+)/)
  if (m && Number(m[1]) > 100) console.log(f + ':' + (i + 1) + ': page size ' + m[1] + ' is above 100')
})
`
const PATTERN = { schema: 'pattern/1', id: 'cursor-pagination', version: 1, name: 'Cursor pagination', category: 'api', status: 'approved',
  scope: ['src/**'], problem: 'Lists can outgrow one response',
  constraints: [{ id: 'CP1', rule: 'Page with an opaque cursor, never an offset', mandatory: true, check: 'judgment' },
    { id: 'CP2', rule: 'Cap the page size at 100', mandatory: true, check: 'max-page-size' },
    { id: 'CP3', rule: 'Return the next cursor in the body', mandatory: false, check: 'judgment' }],
  prohibited: [{ approach: 'offset paging', consequence: 'rows skip or repeat', instead: 'a cursor', detect: 'an OFFSET in a list query' }],
  references: [], owner: 'api team', history: [{ version: 1, status: 'approved', by: 'a reviewer', at: '2026-01-05' }] }
const EXCEPTION = { schema: 'exception/1', pattern: 'cursor-pagination', version: 1, scope: ['src/legacy.js'], reason: 'the legacy export reads everything',
  alternative: 'a page of 500', impact: 'slower responses', approver: 'a reviewer', granted: '2026-01-01', expires: '2099-01-01' }
const RULE = { schema: 'rule/1', id: 'max-page-size', version: 1, name: 'Pages hold at most 100 rows', category: 'api', severity: 'high',
  mode: 'enforce', scope: ['src/**'], command: 'node tools/max-page.mjs {files}', adapter: 'lines', remediation: 'Cap pageSize at 100.' }

const BASE = {
  'README.md': '# orders service\n',
  'tools/extract.mjs': EXTRACT,
  'tools/max-page.mjs': MAX_PAGE,
  '.masterdevs/extractors/fixture.json': { schema: 'extractor/1', id: 'fixture', command: 'node {repo}/tools/extract.mjs {out}', covers: ['app/**', 'src/**'] },
  '.masterdevs/patterns/cursor-pagination.json': PATTERN,
  '.masterdevs/patterns/exceptions.json': [EXCEPTION],
  '.masterdevs/rules/max-page-size.json': RULE,
  'app/api.json': [{ method: 'GET', path: '/orders' }],
  'src/orders.js': 'export function listOrders(db) {\n  return db.all()\n}\n',
  'src/refund.js': 'export function refund(order) {\n  return order\n}\n',
}
// The build that keeps the design: cursor paging, a page of 50, the refund notifies.
const BUILT = {
  'src/orders.js': "import { encode } from './cursor.js'\nconst options = { pageSize: 50 }\nexport function listOrders(db, after) {\n  return db.after(after, options).map(encode)\n}\n",
  'src/cursor.js': "import { pack } from './cursor-codec.js'\nexport const encode = (row) => pack(row.id)\n",
  'src/cursor-codec.js': "export const pack = (id) => Buffer.from(String(id)).toString('base64')\n",
  'src/refund.js': "export function refund(order, notify) {\n  notify(order.customer)\n  return order\n}\n",
}
const option = (id, summary) => ({ id, summary })
const PLAN = {
  summary: 'List orders a page at a time',
  steps: [{ title: 'Page the order list', intent: 'cursor paging', files: ['src/orders.js', 'src/cursor.js', 'src/legacy.js', 'src/refund.js'],
    acceptance: [], reuse: [], tests: [] }],
  patterns: [{ id: 'cursor-pagination', version: 1, use: 'the order list', deviation: '' }],
  decisions: [
    { id: 'D1', class: 'recommended', question: 'How does the order list page?', why: 'lists grow', existing: 'all rows', evidence: [], recommended: 'A',
      options: [option('A', 'an opaque cursor on the order id'), option('B', 'offset paging')], constraints: ['Cap the page size at 100'],
      diagrams: [{ title: 'Order list paging', kind: 'flow', shows: 'A', nodes: [{ id: 'list', label: 'listOrders', ref: 'src/orders.js:listOrders' },
        { id: 'cur', label: 'encode', ref: 'src/cursor.js:encode' }], edges: [{ from: 'list', to: 'cur', label: 'encodes' }] }] },
    { id: 'D2', class: 'delegated', question: 'How is the cursor encoded?', why: '', existing: '', evidence: [], recommended: 'A',
      options: [option('A', 'base64 of the id')], constraints: ['The cursor is opaque to callers'],
      diagrams: [{ title: 'Cursor', kind: 'flow', shows: 'current', nodes: [{ id: 'c', label: 'encode', ref: 'src/cursor.js:encode' },
        { id: 'k', label: 'pack', ref: 'src/cursor-codec.js:pack' }], edges: [] }] },
    { id: 'D3', class: 'required', question: 'Does a refund notify the customer?', why: '', existing: '', evidence: [], recommended: 'A',
      options: [option('A', 'notify after the refund'), option('B', 'no notice')],
      diagrams: [{ title: 'Refund', kind: 'sequence', shows: 'A', nodes: [{ id: 'w', label: 'refund', ref: 'src/refund.js:refund' }], edges: [] }] },
    { id: 'D4', class: 'informational', question: 'Which log format?', why: '', existing: '', evidence: [], recommended: 'A', options: [option('A', 'json')] },
  ],
}
const decided = (id, extra) => ({ schema: 'decision/1', id, at: '2026-01-02', ...extra })
const STATE = { decisions: [decided('D1', { state: 'approved', option: 'A', by: 'a reviewer' }), decided('D2', { state: 'delegated', by: 'plan' }),
  decided('D3', { state: 'approved', option: 'A', by: 'a reviewer' }), decided('D4', { state: 'proposed' })], reviews: [] }

const repo = path.join(scratch, 'repo')
fs.mkdirSync(repo)
git(repo, 'init', '--quiet', '-b', 'main')
write(repo, BASE)
git(repo, 'add', '-A')
git(repo, 'commit', '--quiet', '-m', 'base')

let runs = 0
// A run directory whose plan was approved for a build at the base commit.
function newRun({ plan = PLAN, state = STATE, checkpoint = true } = {}) {
  const dir = path.join(scratch, `run-${++runs}`)
  fs.mkdirSync(dir)
  if (plan) write(dir, { 'plan.json': plan })
  if (state) write(dir, { 'decisions.json': state })
  build({})
  if (checkpoint) assert.equal(run(path.join(SCRIPTS, 'harness.mjs'), repo, 'record', '--run-dir', dir, '--checkpoint', 'build').status, 0)
  return dir
}
// The worktree as the build left it: the base plus these files, uncommitted.
function build(files) {
  git(repo, 'checkout', '--quiet', '--', '.')
  git(repo, 'clean', '--quiet', '-fd')
  write(repo, files)
}
const conform = (dir, ...args) => run(SCRIPT, repo, ...args, '--run-dir', dir, '--repo', repo)
// The evaluator's answers: every requirement it must judge satisfied with a cited line, unless overridden.
function answers(dir, overrides = {}, unexpected = []) {
  const prep = conform(dir, 'prepare').json
  const judged = prep.requirements.filter((r) => !prep.checks[r.id] && !r.unresolved)
  return { judgedAt: prep.judgedAt, unexpected,
    results: judged.map((r) => ({ requirement: r.id, mandatory: r.mandatory, status: 'satisfied', evidence: ['src/orders.js:3 reads the page after the cursor'], safe: false, ...(overrides[r.id] || {}) })) }
}
function record(dir, judgments, ...args) {
  const file = path.join(dir, `answers-${Math.random().toString(36).slice(2)}.json`)
  if (judgments) fs.writeFileSync(file, JSON.stringify(judgments))
  const r = conform(dir, 'record', ...(judgments ? ['--file', file] : []), ...args)
  assert.notEqual(r.status, 2, r.stderr)
  const history = JSON.parse(fs.readFileSync(path.join(dir, 'conformance', 'conformance.json'), 'utf8'))
  const last = history.runs[history.runs.length - 1]
  return { ...r, history, last, result: (id) => last.results.find((x) => x.requirement === id) }
}

const scenarios = []
function scenario(name, fn) {
  fn()
  scenarios.push(name)
  console.log(`✓ ${name}`)
}

try {
  scenario('conformance: the approved design becomes requirements; examples and informational choices do not', () => {
    const catalog = { patterns: [PATTERN], exceptions: [EXCEPTION] }
    const reqs = requirementsOf(PLAN, STATE, catalog, new Set(['max-page-size']), '2026-06-01')
    assert.deepEqual(reqs.map((r) => r.id), ['D1', 'D1.C1', 'D2.C1', 'D3', 'cursor-pagination.CP1', 'cursor-pagination.CP2', 'cursor-pagination.CP3', 'cursor-pagination.P1'])
    reqs.forEach((r) => assert.deepEqual(validate('requirement', r), [], r.id))
    const by = (id) => reqs.find((r) => r.id === id)
    assert.equal(by('D1').expects, 'A: an opaque cursor on the order id')
    assert.deepEqual(by('D1').prohibits, ['B: offset paging'], 'an option not chosen must not be built')
    assert.deepEqual(by('D1').scope, ['src/orders.js', 'src/cursor.js'])
    assert.equal(by('D2.C1').variation, 'any option inside this constraint (delegated)')
    assert.equal(by('cursor-pagination.CP2').verify.strategy, 'deterministic')
    assert.equal(by('cursor-pagination.CP3').mandatory, false, 'an optional constraint is advice')
    assert.deepEqual(by('cursor-pagination.P1').prohibits, ['offset paging'])
    assert.deepEqual(by('cursor-pagination.CP1').exceptions.map((e) => e.scope), [['src/legacy.js']])
    assert.deepEqual(requirementsOf(PLAN, STATE, catalog, new Set(), '2100-01-01')[4].exceptions, [], 'an expired exception permits nothing')
    const pinned = requirementsOf({ ...PLAN, patterns: [{ ...PLAN.patterns[0], deviation: 'a page of 200 for the export' }] }, STATE, catalog)
    assert.equal(pinned.find((r) => r.id === 'cursor-pagination.CP2').variation, 'approved at the plan stop: a page of 200 for the export')
    const reviewing = requirementsOf(PLAN, { decisions: [decided('D3', { state: 'reviewing' })] }, catalog)
    assert.match(reviewing.find((r) => r.id === 'D3').unresolved, /no approved choice/)
    assert.equal(reviewing.find((r) => r.id === 'D1').expects, 'A: an opaque cursor on the order id', 'a recommended decision nobody changed was approved with the plan')
    const moved = requirementsOf(PLAN, STATE, { patterns: [{ ...PATTERN, version: 2 }], exceptions: [] })
    assert.match(moved.find((r) => r.id === 'cursor-pagination').unresolved, /pinned version 1/)
  })

  const ok = newRun()
  build(BUILT)
  const compliant = record(ok, answers(ok))
  scenario('conformance: a build that keeps the design conforms, bound to the design and code it judged', () => {
    assert.equal(compliant.status, 0)
    assert.equal(compliant.last.outcome, 'conforms')
    assert.deepEqual(validate('conformance', compliant.last), [])
    assert.equal(compliant.result('cursor-pagination.CP2').status, 'satisfied')
    assert.equal(compliant.result('cursor-pagination.CP2').by, 'rule max-page-size', 'the rule settles it, not the evaluator')
    assert.equal(compliant.last.unexpected.length, 0, 'a new link inside a delegated decision is the engineer\'s call')
    assert.notEqual(compliant.last.head.tree, git(repo, 'rev-parse', 'HEAD^{tree}'), 'the uncommitted build is what was judged')
    assert.ok(compliant.last.design.revision)
    assert.deepEqual(compliant.last.needsYou, [])
  })

  scenario('conformance: an endpoint the plan never named needs a person, even when the evaluator calls it an improvement', () => {
    const dir = newRun()
    build({ ...BUILT, 'app/api.json': JSON.stringify([{ method: 'GET', path: '/orders' }, { method: 'POST', path: '/orders/export' }], null, 2) + '\n' })
    const prep = conform(dir, 'prepare').json
    assert.deepEqual(prep.unexpected.map((u) => u.id), ['added:api:POST /orders/export'])
    const r = record(dir, answers(dir, {}, [{ id: 'added:api:POST /orders/export', beneficial: true, why: 'customers asked for exports' }]))
    assert.equal(r.status, 1)
    assert.equal(r.last.outcome, 'deviates')
    assert.equal(r.last.unexpected[0].needsApproval, true)
    const ask = r.last.needsYou.find((c) => c.id === 'added:api:POST /orders/export')
    assert.equal(ask.default, 'approve it as a new decision', 'a beneficial change is recommended for approval, not passed')
  })

  scenario('conformance: a difference passes only where a person allowed it', () => {
    build(BUILT)
    const r = record(ok, answers(ok, {
      'D2.C1': { status: 'permitted variation', evidence: ['src/cursor-codec.js:1 encodes with base64'] },
      'D1': { status: 'permitted variation', evidence: ['src/orders.js:4 pages by created time'], reason: 'a better sort key' },
    }))
    assert.equal(r.result('D2.C1').status, 'permitted variation')
    assert.equal(r.result('D1').status, 'violated')
    assert.match(r.result('D1').reason, /no variation was approved/)
    assert.equal(r.last.outcome, 'deviates')
  })

  scenario('conformance: a missing workflow step is a deviation even when the tests pass, and a claim needs evidence', () => {
    build(BUILT)
    const r = record(ok, answers(ok, {
      'D3': { status: 'not implemented', evidence: ['src/refund.js:1 never notifies'], actual: 'no notice is sent', significance: 'high', safe: false },
      'D1.C1': { status: 'satisfied', evidence: [] },
      'cursor-pagination.CP1': { status: 'pretty good' },
    }))
    assert.equal(r.result('D3').status, 'not implemented')
    assert.equal(r.result('D1.C1').status, 'unverifiable', 'a status without evidence')
    assert.equal(r.result('cursor-pagination.CP1').status, 'unverifiable', 'an unknown status')
    assert.ok(r.last.needsYou.some((c) => c.id === 'D3' && /change decision D3/.test(c.other)))
  })

  scenario('conformance: an exception counts only for its pattern version and its files', () => {
    const dir = newRun()
    build({ ...BUILT, 'src/legacy.js': 'export const options = { pageSize: 500 }\n' })
    const r = record(dir, answers(dir, {
      'cursor-pagination.CP1': { status: 'approved exception', evidence: ['src/legacy.js:1 reads every row'] },
      'cursor-pagination.CP3': { status: 'approved exception', evidence: ['src/orders.js:4 returns no cursor'] },
    }))
    assert.equal(r.result('cursor-pagination.CP2').status, 'approved exception', 'the rule saw a violation the exception covers')
    assert.equal(r.result('cursor-pagination.CP1').status, 'approved exception')
    assert.equal(r.result('cursor-pagination.CP1').exception.approver, 'a reviewer')
    assert.equal(r.result('cursor-pagination.CP3').status, 'violated', 'no exception covers src/orders.js')
    assert.equal(r.last.outcome, 'conforms', 'an advisory requirement never blocks')
    build({ ...BUILT, 'src/orders.js': BUILT['src/orders.js'].replace('pageSize: 50', 'pageSize: 500') })
    const bad = record(dir, answers(dir))
    assert.equal(bad.result('cursor-pagination.CP2').status, 'violated')
    assert.equal(bad.result('cursor-pagination.CP2').remediation, 'Cap pageSize at 100.')
  })

  scenario('conformance: no approved design, an open decision, or no evaluator is not enough to pass', () => {
    build(BUILT)
    const noPlan = record(newRun({ plan: null, state: null }), null)
    assert.equal(noPlan.last.outcome, 'insufficient')
    assert.ok(noPlan.last.gaps.some((g) => /no plan\.json/.test(g)))
    const unapprovedRun = newRun({ checkpoint: false })
    build(BUILT)
    const unapproved = record(unapprovedRun, answers(unapprovedRun))
    assert.equal(unapproved.last.outcome, 'insufficient')
    assert.ok(unapproved.last.gaps.some((g) => /no "build" checkpoint/.test(g)))
    const open = newRun({ state: { decisions: [...STATE.decisions.filter((d) => d.id !== 'D3'), decided('D3', { state: 'reviewing' })] } })
    const eager = answers(open)
    eager.results.push({ requirement: 'D3', mandatory: true, status: 'satisfied', evidence: ['src/refund.js:2 notifies'], safe: false })
    const r = record(open, eager)
    assert.equal(r.result('D3').status, 'unverifiable', 'an evaluator cannot settle a decision nobody approved')
    assert.match(r.result('D3').reason, /no approved choice/)
    assert.equal(r.last.outcome, 'insufficient')
    const silent = record(newRun(), null)
    assert.equal(silent.result('D1').status, 'unverifiable')
    assert.equal(silent.result('D1').reason, 'no evaluator judged it')
    assert.equal(silent.last.outcome, 'insufficient')
    const none = record(newRun({ plan: { ...PLAN, decisions: [], patterns: [] }, state: null }), null)
    assert.equal(none.last.outcome, 'insufficient', 'a plan with nothing to check is not a pass')
  })

  scenario('conformance: an approved choice that a pinned pattern prohibits is a conflict, not a pass', () => {
    const dir = newRun({ state: { decisions: [decided('D1', { state: 'approved', option: 'B', by: 'a reviewer' }), ...STATE.decisions.slice(1)] } })
    build(BUILT)
    const r = record(dir, answers(dir))
    assert.equal(r.result('D1').status, 'conflicting requirement')
    assert.equal(r.result('cursor-pagination.P1').status, 'conflicting requirement')
    assert.ok(r.last.needsYou.some((c) => /conflict/.test(c.ask)))
    assert.equal(r.last.outcome, 'deviates')
  })

  scenario('conformance: a later change reopens only what it touched, and earlier results are kept', () => {
    const dir = newRun()
    build(BUILT)
    const first = record(dir, answers(dir))
    assert.equal(conform(dir, 'status').status, 0)
    write(repo, { 'src/refund.js': "export function refund(order) {\n  return order\n}\n" })
    const changed = conform(dir, 'status')
    const s = changed.json
    assert.equal(changed.status, 1)
    assert.equal(s.current, false)
    assert.deepEqual(s.stale, ['the code changed'])
    assert.ok(s.affected.includes('D3') && !s.affected.includes('D1'), 'only requirements whose files changed')
    const late = record(dir, { ...answers(dir), judgedAt: first.last.head.tree })
    assert.equal(late.result('D3').status, 'unverifiable')
    assert.equal(late.result('D3').reason, 'the code in its scope changed after it was judged')
    assert.equal(late.result('D1').status, 'satisfied')
    assert.equal(late.history.runs.length, 2)
    assert.deepEqual(late.history.runs[0], first.last, 'the earlier result is kept as it was')
    write(dir, { 'decisions.json': { decisions: [...STATE.decisions.filter((d) => d.id !== 'D1'), decided('D1', { state: 'approved', option: 'B', by: 'a reviewer', constraints: ['Sort by id'] })] } })
    const redesigned = conform(dir, 'status').json
    assert.ok(redesigned.stale.includes('the approved design changed'))
    assert.ok(redesigned.affected.includes('D1') && redesigned.affected.includes('D1.C2'), 'a changed choice and a new constraint reopen')
    assert.ok(!redesigned.affected.includes('cursor-pagination.CP2'), 'an unchanged requirement in untouched files stays')
  })

  scenario('conformance: a deviation fixed in a checked quality batch is satisfied, and only that one', () => {
    const dir = newRun()
    build(BUILT)
    const judged = answers(dir, { 'D1.C1': { status: 'violated', evidence: ['src/orders.js:2 pageSize 150'], safe: true },
      'D3': { status: 'violated', evidence: ['src/refund.js:2 notifies before the refund'], safe: true } })
    write(dir, { 'changes.json': { conformance: judged, quality: { batches: [
      { batch: 1, status: 'accepted', resolved: ['conformance:D1.C1'] }, { batch: 2, status: 'reverted', resolved: ['conformance:D3'] }] } } })
    const r = record(dir, null)
    assert.equal(r.result('D1.C1').status, 'satisfied')
    assert.equal(r.result('D1.C1').remediated, true)
    assert.equal(r.result('D3').status, 'violated', 'a reverted batch fixed nothing')
    assert.equal(r.last.counts.remediated, 1)
  })

  scenario('conformance: the report shows expected and built diagrams, evidence, and escapes what agents wrote', () => {
    const dir = newRun()
    build(BUILT)
    const r = record(dir, answers(dir, { D1: { status: 'violated', evidence: ['src/orders.js:4 </script><img src=x onerror=alert(1)>'], actual: '<b>offset</b> paging' } }), '--standalone')
    const md = fs.readFileSync(r.json.markdown, 'utf8')
    const html = fs.readFileSync(r.json.page, 'utf8')
    assert.match(md, /^## Design conformance: deviates/)
    assert.match(md, /Expected: Order list paging\n\n```mermaid\nflowchart/)
    assert.match(md, /Built: /, 'the structural review draws what was built')
    assert.match(md, /<details><summary>Evidence<\/summary>/)
    assert.ok(!html.includes('<img src=x'), 'agent text is escaped')
    assert.ok(!html.includes('<b>offset</b>'))
    assert.match(html, /^<!doctype html>[\s\S]*mermaid@10\.9\.1/)
    assert.match(html, /Expected: Order list paging/)
  })

  scenario('conformance: review minutes and missed deviations are kept against a named person', () => {
    const answer = path.join(ok, 'review.json')
    fs.writeFileSync(answer, JSON.stringify({ schema: 'conformance-review/1', minutes: 4, missed: ['the export endpoint'] }))
    assert.equal(conform(ok, 'feedback', '--file', answer).status, 2, 'only a named person reviews')
    const r = conform(ok, 'feedback', '--file', answer, '--by', 'a reviewer')
    assert.equal(r.status, 0)
    assert.deepEqual(r.json, { reviews: 1, minutes: 4, missed: 1 })
    assert.equal(conform(ok, 'prepare', '--since', 'nope').json.gaps.some((g) => /no "nope" checkpoint/.test(g)), true)
    assert.equal(run(SCRIPT, repo, 'prepare').status, 2, 'a run directory is required')
  })

  console.log(`\n${scenarios.length}/${scenarios.length} scenarios passed`)
} catch (e) {
  console.error(`\n✗ scenario ${scenarios.length + 1} failed: ${e.message}`)
  process.exitCode = 1
} finally {
  fs.rmSync(scratch, { recursive: true, force: true })
}
