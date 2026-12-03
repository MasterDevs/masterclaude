#!/usr/bin/env node

// Fast, model-free regression checks for structure.mjs: base and head extracted on their own by the
// repository's extractor, compared, grouped into review units, and shown with evidence. The fixture is a
// small orders service whose extractor reads JSON model, API and workflow files and the imports and
// functions in its JavaScript. Every repository here is a throwaway under tmpdir.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SCRIPT = path.join(ROOT, 'plugins/masterdevs/scripts/structure.mjs')
const { validate } = await import(path.join(ROOT, 'plugins/masterdevs/scripts/harness.mjs'))
const { compareSnapshots, reviewUnits } = await import(SCRIPT)
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'masterdevs-structure-'))
const env = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Example', GIT_AUTHOR_EMAIL: 'example@example.com',
  GIT_COMMITTER_NAME: 'Example', GIT_COMMITTER_EMAIL: 'example@example.com',
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
}

const git = (repo, ...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: 'pipe', env }).trim()
function write(repo, files) {
  for (const [rel, body] of Object.entries(files)) {
    if (body === null) { fs.rmSync(path.join(repo, rel), { force: true }); continue }
    fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true })
    fs.writeFileSync(path.join(repo, rel), body)
  }
}
let repoCount = 0
function newRepo(files) {
  const repo = path.join(scratch, `repo-${++repoCount}`)
  fs.mkdirSync(repo, { recursive: true })
  git(repo, 'init', '--quiet', '-b', 'main')
  write(repo, files)
  git(repo, 'add', '-A')
  git(repo, 'commit', '--quiet', '-m', 'base')
  return repo
}
function commit(repo, files, message = 'head') {
  write(repo, files)
  git(repo, 'add', '-A')
  git(repo, 'commit', '--quiet', '-m', message)
}
function structure(repo, ...args) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args, '--repo', repo], { cwd: repo, env, encoding: 'utf8' })
  const json = r.status === 2 ? null : (() => { try { return JSON.parse(r.stdout) } catch { return r.stdout } })()
  return { status: r.status, json, stderr: r.stderr }
}

// The repository's own extractor: plain Node, reading the files of whichever revision it runs in.
const EXTRACT = `import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
const out = { entities: [], relations: [], limitations: [] }
const read = (f) => fs.readFileSync(f, 'utf8')
const lineOf = (f, needle) => \`\${f}:\${read(f).split('\\n').findIndex((l) => l.includes(needle)) + 1}\`
const walk = (d) => (fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)])) : [])
if (fs.existsSync('app/models.json')) {
  for (const [name, m] of Object.entries(JSON.parse(read('app/models.json')))) {
    out.entities.push({ id: \`model:\${name}\`, kind: 'model', name, ref: lineOf('app/models.json', \`"\${name}"\`), attrs: { fields: Object.keys(m.fields) } })
    for (const [field, to] of Object.entries(m.fk || {})) out.relations.push({ from: \`model:\${name}\`, to: \`model:\${to}\`, kind: 'fk', ref: lineOf('app/models.json', \`"\${field}": "\${to}"\`), attrs: { field } })
  }
}
if (fs.existsSync('app/api.json')) {
  for (const a of JSON.parse(read('app/api.json'))) out.entities.push({ id: \`api:\${a.method} \${a.path}\`, kind: 'api', name: \`\${a.method} \${a.path}\`, ref: lineOf('app/api.json', a.path), attrs: a })
}
if (fs.existsSync('app/workflows.json')) {
  for (const [name, steps] of Object.entries(JSON.parse(read('app/workflows.json')))) {
    out.entities.push({ id: \`workflow:\${name}\`, kind: 'workflow', name, ref: lineOf('app/workflows.json', name) })
    steps.forEach((s, i) => {
      out.entities.push({ id: \`activity:\${s.activity}\`, kind: 'activity', name: s.activity, ref: lineOf('app/workflows.json', s.activity) })
      out.relations.push({ from: \`workflow:\${name}\`, to: \`activity:\${s.activity}\`, kind: 'runs', ref: lineOf('app/workflows.json', s.activity), attrs: { order: i, ...(s.parallel ? { parallel: s.parallel } : {}) } })
    })
  }
}
for (const f of walk('src').filter((f) => f.endsWith('.js'))) {
  const lines = read(f).split('\\n')
  out.entities.push({ id: \`module:\${f}\`, kind: 'module', name: f, ref: \`\${f}:1\` })
  lines.forEach((l, i) => {
    const imp = l.match(/^import .* from '\\.\\/([^']+)'/)
    if (imp) out.relations.push({ from: \`module:\${f}\`, to: \`module:src/\${imp[1]}\`, kind: 'imports', ref: \`\${f}:\${i + 1}\` })
    if (/import\\(\`/.test(l)) {
      out.relations.push({ from: \`module:\${f}\`, to: 'module:src/handlers/*', kind: 'imports', ref: \`\${f}:\${i + 1}\`, inferred: true, confidence: 'low' })
      out.limitations.push({ ref: \`\${f}:\${i + 1}\`, construct: 'dynamic import', why: 'the module name is built at run time' })
    }
    const fn = l.match(/^export function (\\w+)\\(/)
    if (fn) {
      const end = lines.findIndex((x, k) => k > i && x === '}')
      const body = lines.slice(i + 1, end).join('\\n')
      out.entities.push({ id: \`function:\${f}#\${fn[1]}\`, kind: 'function', name: fn[1], ref: \`\${f}:\${i + 1}\`, fingerprint: crypto.createHash('sha1').update(body).digest('hex') })
    }
  })
}
fs.writeFileSync(process.argv[2], JSON.stringify(out))
`
const EXTRACTOR = JSON.stringify({ schema: 'extractor/1', id: 'fixture', command: 'node {repo}/tools/extract.mjs {out}', covers: ['app/**', 'src/**'] })

const BASE = {
  'README.md': '# orders service\n',
  'tools/extract.mjs': EXTRACT,
  '.masterdevs/extractors/fixture.json': EXTRACTOR,
  'app/models.json': JSON.stringify({ Order: { fields: { id: 'int', total_cents: 'int' } },
    LineItem: { fields: { id: 'int', order: 'fk' }, fk: { order: 'Order' } } }, null, 2) + '\n',
  'app/api.json': JSON.stringify([{ method: 'GET', path: '/orders/{id}', response: ['id', 'total_cents', 'currency'], auth: 'user' }], null, 2) + '\n',
  'app/workflows.json': JSON.stringify({ RefundWorkflow: [{ activity: 'check_refund' }, { activity: 'update_total' }, { activity: 'notify_customer' }] }, null, 2) + '\n',
  'src/orders.js': "import { money } from './money.js'\n\nexport function computeTotal(items) {\n  return items.reduce((n, i) => n + i.cents, 0)\n}\n",
  'src/money.js': 'export function money(c) {\n  return c / 100\n}\n',
  'src/plugins.js': 'export function load(kind) {\n  return kind\n}\n',
  'src/registry.js': 'export function find(name) {\n  return import(`./${name}.js`)\n}\n',
  'tests/fixtures/orders.json': '[]\n',
}
const HEAD = {
  'app/models.json': JSON.stringify({ Order: { fields: { id: 'int', total_cents: 'int' } },
    Invoice: { fields: { id: 'int', order: 'fk' }, fk: { order: 'Order' } },
    LineItem: { fields: { id: 'int', invoice: 'fk' }, fk: { invoice: 'Invoice' } } }, null, 2) + '\n',
  'app/api.json': JSON.stringify([{ method: 'GET', path: '/orders/{id}', response: ['id', 'total_cents'], auth: 'user' }], null, 2) + '\n',
  'app/workflows.json': JSON.stringify({ RefundWorkflow: [{ activity: 'check_refund' }, { activity: 'update_total', parallel: 'after-check' },
    { activity: 'notify_customer', parallel: 'after-check' }] }, null, 2) + '\n',
  'src/orders.js': "import { money } from './money.js'\nimport { charge } from './billing.js'\n\nexport function orderTotal(items) {\n  return items.reduce((n, i) => n + i.cents, 0)\n}\n",
  'src/billing.js': 'export function charge(c) {\n  return c\n}\n',
  'src/plugins.js': 'export function load(kind) {\n  return import(`./handlers/${kind}.js`)\n}\n',
  'tests/fixtures/orders.json': JSON.stringify(Array.from({ length: 3000 }, (_, i) => ({ id: i, total_cents: i * 10 })), null, 0).split('},').join('},\n') + '\n',
}
const PLAN = {
  summary: 'Bill orders through invoices',
  steps: [
    { title: 'Store invoices and link line items to them', files: ['app/models.json'],
      tests: [{ name: 'invoice link test', protects: 'a line item points at its invoice' }], acceptance: ['every line item has an invoice'] },
    { title: 'Rename the total function', files: ['src/orders.js'], tests: [], acceptance: [] },
  ],
  decisions: [{ id: 'D1', question: 'Where do line items point?', diagrams: [{ nodes: [{ id: 'm', label: 'Models', ref: 'app/models.json' }] }] }],
}

const scenarios = []
function scenario(name, fn) {
  fn()
  scenarios.push(name)
  console.log(`✓ ${name}`)
}

try {
  // One base and one head with every kind of change; most scenarios read the same review.
  const repo = newRepo(BASE)
  commit(repo, HEAD)
  const reviewOf = (...args) => {
    const out = path.join(scratch, `out-${Math.random().toString(36).slice(2)}`)
    const r = structure(repo, 'diff', '--base', 'HEAD~1', '--head', 'HEAD', '--out', out, ...args)
    assert.equal(r.status, 0, r.stderr)
    return { out, review: JSON.parse(fs.readFileSync(path.join(out, 'structure.json'), 'utf8')),
      html: fs.readFileSync(path.join(out, 'structure.html'), 'utf8'), md: fs.readFileSync(path.join(out, 'structure.md'), 'utf8') }
  }
  const plain = reviewOf()
  const changes = plain.review.units.flatMap((u) => u.changes)
  const links = plain.review.units.flatMap((u) => u.relations)
  const change = (id) => changes.find((c) => c.id === id)

  scenario('structure: base and head are extracted on their own, the worktree is untouched, and a second run is cached', () => {
    assert.equal(plain.review.outcome, 'complete')
    assert.equal(plain.review.coverage.cached, false)
    assert.equal(change('model:Invoice').change, 'added', 'a model only the head has')
    assert.equal(git(repo, 'status', '--porcelain'), '', 'extraction leaves the worktree as it was')
    const again = reviewOf()
    assert.equal(again.review.coverage.cached, true)
    const cache = path.join(repo, '.git', 'masterdevs', 'snapshots')
    const snaps = fs.readdirSync(cache).map((f) => JSON.parse(fs.readFileSync(path.join(cache, f), 'utf8')))
    assert.equal(snaps.length, 2)
    snaps.forEach((s) => assert.deepEqual(validate('snapshot', s), []))
  })

  scenario('structure: a changed data link shows in a focused model diagram, removed and new in place', () => {
    const fk = links.filter((r) => r.kind === 'fk')
    assert.ok(fk.some((r) => r.change === 'removed' && r.from === 'model:LineItem' && r.to === 'model:Order'))
    assert.ok(fk.some((r) => r.change === 'added' && r.from === 'model:LineItem' && r.to === 'model:Invoice'))
    const erd = plain.review.units.flatMap((u) => u.diagrams).find((g) => g.kind === 'entity')
    assert.ok(erd, 'a data change gets a model diagram')
    assert.match(plain.html, /LineItem \|\|--o\{ Order : &quot;fk, removed&quot;/)
    assert.match(plain.html, /LineItem \|\|--o\{ Invoice : &quot;fk, new&quot;/)
  })

  scenario('structure: a workflow whose steps now run in parallel shows its order before and after', () => {
    const runs = links.filter((r) => r.kind === 'runs' && r.change === 'modified')
    assert.deepEqual(runs.map((r) => r.to).sort(), ['activity:notify_customer', 'activity:update_total'])
    const seqs = plain.review.units.flatMap((u) => u.diagrams).filter((g) => g.kind === 'sequence')
    assert.deepEqual(seqs.map((g) => g.shows), ['base', 'head'])
    const html = plain.html.split('RefundWorkflow: what it runs')
    assert.ok(!/  par\n/.test(html[1].split('</pre>')[0]), 'before: one after another')
    assert.match(html[2].split('</pre>')[0], /  par\n[\s\S]*  and\n[\s\S]*  end/, 'after: in parallel')
  })

  scenario('structure: an API that drops a response field can break callers and needs care first', () => {
    const api = change('api:GET /orders/{id}')
    assert.equal(api.change, 'modified')
    assert.deepEqual(api.attrs, [{ key: 'response', added: [], removed: ['currency'] }])
    assert.equal(api.breaking, true)
    assert.equal(api.risk, 'high')
    assert.deepEqual(plain.review.summary.breaking.sort(), ['GET /orders/{id}', 'LineItem'], 'a model that loses a field breaks too')
    assert.equal(plain.review.units[0].risk, 'high', 'units needing care come first')
  })

  scenario('structure: a renamed function is one rename, with the evidence, not a removal and an addition', () => {
    const r = change('function:src/orders.js#orderTotal')
    assert.equal(r.change, 'renamed')
    assert.equal(r.from, 'function:src/orders.js#computeTotal')
    assert.equal(r.confidence, 'high')
    assert.equal(r.risk, 'low', 'a rename that keeps the body is low risk')
    assert.ok(!change('function:src/orders.js#computeTotal'), 'no separate removal')
  })

  scenario('structure: a dynamic import is shown as inferred and listed as something it could not resolve', () => {
    const dyn = links.find((r) => r.inferred)
    assert.equal(dyn.to, 'module:src/handlers/*')
    assert.equal(dyn.confidence, 'low')
    assert.deepEqual(plain.review.limitations.map((l) => [l.construct, l.ref]), [['dynamic import', 'src/plugins.js:2']])
    assert.ok(plain.review.units.some((u) => u.confidence === 'low'))
    assert.match(plain.html, /What this page cannot show[\s\S]*dynamic import at src\/plugins\.js:2/)
  })

  scenario('structure: a 3000-line fixture is low risk and kept apart from the code it does not change', () => {
    const tests = plain.review.units.find((u) => u.purpose === 'Tests and fixtures')
    assert.equal(tests.risk, 'low')
    assert.equal(tests.files[0].file, 'tests/fixtures/orders.json')
    assert.ok(tests.files[0].added >= 3000)
    assert.deepEqual(plain.review.coverage.uncovered, ['tests/fixtures/orders.json'], 'outside every extractor, and said so')
  })

  scenario('structure: with a plan, a large change groups by plan step and an unplanned dependency stands out with its source line', () => {
    fs.writeFileSync(path.join(scratch, 'plan.json'), JSON.stringify(PLAN))
    const { review, html } = reviewOf('--plan', path.join(scratch, 'plan.json'))
    const step1 = review.units.find((u) => u.purpose === 'Store invoices and link line items to them')
    assert.equal(step1.purposeFrom, 'plan step')
    assert.deepEqual(step1.changes.map((c) => c.id).sort(), ['model:Invoice', 'model:LineItem'])
    assert.deepEqual(step1.verification, ['invoice link test — protects a line item points at its invoice', 'every line item has an invoice'])
    assert.deepEqual(step1.decisions, ['D1'])
    const step2 = review.units.find((u) => u.purpose === 'Rename the total function')
    const billing = step2.relations.find((r) => r.to === 'module:src/billing.js')
    assert.equal(billing.unexpected, true)
    assert.equal(billing.ref, 'src/orders.js:2')
    assert.equal(step2.risk, 'high')
    const outside = review.units.filter((u) => /^Not in the plan/.test(u.purpose))
    assert.ok(outside.some((u) => u.changes.some((c) => c.id === 'api:GET /orders/{id}' && c.design === 'unexpected')))
    assert.equal(review.units.find((u) => u.purpose === 'Tests and fixtures').design[0], 'permitted detail')
    assert.match(html, /data-design="[^"]*unexpected/)
  })

  scenario('structure: every diagram part and link names its source, and links to the exact revision and line', () => {
    const { review, html } = reviewOf('--source-url', 'https://example.test/blob/{rev}/{path}#L{line}')
    const head = git(repo, 'rev-parse', 'HEAD')
    const flow = review.units.flatMap((u) => u.diagrams).find((g) => g.kind === 'flow')
    assert.ok(flow.edges.every((e) => e.ref || e.inferred), 'every edge has a source or says it is inferred')
    assert.ok(flow.edges.some((e) => e.url === `https://example.test/blob/${head}/src/orders.js#L2`))
    assert.match(html, new RegExp(`click n\\w+ href &quot;https://example\\.test/blob/${head}/src/`))
    assert.match(html, new RegExp(`<a href="https://example\\.test/blob/${head}/src/orders\\.js#L2">src/orders\\.js:2</a>`))
    const unsafe = reviewOf('--source-url', 'javascript:alert(1)//{path}')
    assert.ok(!/href="javascript:/.test(unsafe.html), 'only https links')
    assert.ok(!JSON.stringify(unsafe.review).includes('javascript:'), 'an unsafe template makes no link at all')
  })

  scenario('structure: the page escapes extracted text, filters units, and works as an artifact, standalone and in a pull request', () => {
    const evil = newRepo({ 'tools/echo.mjs': "import fs from 'node:fs'\nconst n = fs.readFileSync('name.txt', 'utf8')\nfs.writeFileSync(process.argv[2], JSON.stringify({ entities: [{ id: 'm', kind: 'model', name: n, ref: 'name.txt:1', attrs: { n } }] }))\n",
      '.masterdevs/extractors/echo.json': JSON.stringify({ schema: 'extractor/1', id: 'echo', command: 'node {repo}/tools/echo.mjs {out}', covers: ['**'] }),
      'name.txt': 'Order' })
    commit(evil, { 'name.txt': '</script><img src=x onerror=alert(1)>' })
    const out = path.join(scratch, 'evil')
    assert.equal(structure(evil, 'diff', '--base', 'HEAD~1', '--head', 'HEAD', '--out', out).status, 0)
    const html = fs.readFileSync(path.join(out, 'structure.html'), 'utf8')
    assert.ok(!html.includes('<img src=x'), 'extracted text is escaped')
    assert.ok(!/<!doctype/i.test(html), 'an artifact page carries no skeleton of its own')
    for (const f of ['risk', 'kind', 'plan', 'confidence', 'component']) assert.match(plain.html, new RegExp(`data-filter="${f}"`))
    assert.match(plain.html, /Material changes this page missed/)
    assert.match(plain.md, /^## Structural review/)
    assert.match(plain.md, /\| U1 \| high \|/)
    assert.match(plain.md, /does not replace reading the diff/)
    assert.equal(structure(evil, 'diff', '--base', 'HEAD~1', '--head', 'HEAD', '--out', out, '--standalone').status, 0)
    assert.match(fs.readFileSync(path.join(out, 'structure.html'), 'utf8'), /^<!doctype html>[\s\S]*mermaid@10\.9\.1/)
  })

  scenario('structure: with no extractor, or a failed one, the review lists files and says what it cannot see', () => {
    const bare = newRepo({ 'a.js': 'one\n' })
    write(bare, { 'a.js': 'two\n' })
    const r = structure(bare, 'diff', '--base', 'HEAD')
    assert.equal(r.status, 0)
    assert.equal(r.json.outcome, 'partial')
    assert.match(r.json.headline.join(' '), /No extractor is set up/)
    assert.deepEqual(r.json.units.map((u) => u.refs), [['a.js']], 'the uncommitted worktree is the head')
    const broken = newRepo({ '.masterdevs/extractors/x.json': JSON.stringify({ schema: 'extractor/1', id: 'x', command: 'echo boom; exit 3', covers: ['**'] }),
      '.masterdevs/extractors/y.json': JSON.stringify({ schema: 'extractor/1', id: 'y', command: 'no-such-extractor-tool {out}', covers: ['**'] }), 'a.js': 'one\n' })
    commit(broken, { 'a.js': 'two\n' })
    const b = structure(broken, 'diff', '--base', 'HEAD~1', '--head', 'HEAD')
    assert.equal(b.json.outcome, 'partial')
    assert.deepEqual(b.json.coverage.failed.map((f) => [f.id, f.outcome]), [['x', 'failed'], ['y', 'unavailable'], ['x', 'failed'], ['y', 'unavailable']])
    assert.ok(!fs.existsSync(path.join(broken, '.git', 'masterdevs', 'snapshots')), 'a failed extraction is never cached')
    write(broken, { '.masterdevs/extractors/z.json': JSON.stringify({ schema: 'extractor/1', id: 'other', command: 'true' }) })
    const check = structure(broken, 'check')
    assert.equal(check.status, 1)
    assert.ok(check.json.problems.some((p) => /covers is missing/.test(p)))
    assert.ok(check.json.problems.some((p) => /file name must be the id/.test(p)))
    assert.equal(structure(bare, 'diff').status, 2, 'a base is required')
    assert.equal(structure(bare, 'diff', '--base', 'no-such-rev').status, 2)
  })

  scenario('structure: each breaking and risk rule holds on its own', () => {
    const ent = (id, category, ref, attrs, extra = {}) => ({ id, kind: 'part', name: id, category, ref, attrs, ...extra })
    const base = { entities: [
      ent('api:required', 'api', 'app/api.json:1', { required: ['id'] }), ent('api:method', 'api', 'app/api.json:2', { method: 'GET' }),
      ent('data:nullable', 'data', 'app/models.json:1', { nullable: true }), ent('api:gone', 'api', 'app/api.json:3', {}),
      ent('api:access', 'api', 'app/api.json:4', { permission: 'user' }), ent('api:summary', 'api', 'app/api.json:5', { summary: 'a' }),
      ent('test:case', 'tests', 'tests/case.js:1', { title: 'a' })], relations: [] }
    const head = { entities: [
      ent('api:required', 'api', 'app/api.json:1', { required: ['id', 'name'] }), ent('api:method', 'api', 'app/api.json:2', { method: 'POST' }),
      ent('data:nullable', 'data', 'app/models.json:1', { nullable: false }),
      ent('api:access', 'api', 'app/api.json:4', { permission: 'admin' }), ent('api:summary', 'api', 'app/api.json:5', { summary: 'b' }),
      ent('test:case', 'tests', 'tests/case.js:1', { title: 'b' }), ent('svc:extra', 'architecture', 'src/extra.js:1', {})], relations: [] }
    const cmp = compareSnapshots(base, head)
    const files = ['app/api.json', 'app/models.json', 'tests/case.js', 'src/extra.js', 'tests/accept.feature'].map((file) => ({ file }))
    const plan = { steps: [{ title: 'Change the orders interface', files: ['app/api.json', 'app/models.json'] }] }
    const units = reviewUnits({ cmp, files, head, base, plan, protectedGlobs: ['tests/accept.*'] })
    const of = (id) => cmp.changes.find((c) => c.id === id)
    assert.deepEqual(cmp.changes.filter((c) => c.breaking).map((c) => c.id).sort(), ['api:gone', 'api:method', 'api:required', 'data:nullable'])
    assert.deepEqual(['api:access', 'api:summary', 'test:case', 'svc:extra'].map((id) => of(id).risk), ['high', 'medium', 'low', 'high'])
    assert.ok(of('api:access').reasons.includes('security'))
    assert.ok(of('svc:extra').reasons.includes('not in the plan'))
    assert.equal(units.flatMap((u) => u.files).find((f) => f.file === 'tests/accept.feature').risk, 'high', 'a protected acceptance file')
  })

  scenario('structure: review time and what the page missed are kept, against a named person', () => {
    const answer = path.join(scratch, 'answer.json')
    fs.writeFileSync(answer, JSON.stringify({ schema: 'structure-review/1', minutes: 7.5, reviewed: ['U1', 'U99'], missed: ['the refund email changed'] }))
    assert.equal(structure(repo, 'feedback', '--out', plain.out, '--file', answer).status, 2, 'only a named person reviews')
    const r = structure(repo, 'feedback', '--out', plain.out, '--file', answer, '--by', 'a reviewer')
    assert.equal(r.status, 0)
    assert.deepEqual(r.json, { reviews: 1, minutes: 7.5, missed: 1 })
    const saved = JSON.parse(fs.readFileSync(path.join(plain.out, 'structure.json'), 'utf8')).reviews[0]
    assert.deepEqual(saved.reviewed, ['U1'], 'an unknown unit is dropped')
  })

  console.log(`\n${scenarios.length}/${scenarios.length} scenarios passed`)
} catch (e) {
  console.error(`\n✗ scenario ${scenarios.length + 1} failed: ${e.message}`)
  process.exitCode = 1
} finally {
  fs.rmSync(scratch, { recursive: true, force: true })
}
