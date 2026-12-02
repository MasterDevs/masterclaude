#!/usr/bin/env node

// Fast, model-free regression checks for harness.mjs: the repository config, record shapes, the
// "missing evidence is never passed" rule, the execution record, and the protected-file check. Also
// patterns.mjs, the first capability script built on it: matching, lifecycle, exceptions, pins.
// Every repository here is a throwaway under tmpdir.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SCRIPT = path.join(ROOT, 'plugins/masterdevs/scripts/harness.mjs')
const { validate, overallOutcome, updateExecution, validateConfig, planFiles } = await import(SCRIPT)
const PATTERNS = path.join(ROOT, 'plugins/masterdevs/scripts/patterns.mjs')
const FITNESS = path.join(ROOT, 'plugins/masterdevs/scripts/fitness.mjs')
const DECISIONS = path.join(ROOT, 'plugins/masterdevs/scripts/decisions.mjs')
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'masterdevs-harness-'))
const env = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Example', GIT_AUTHOR_EMAIL: 'example@example.com',
  GIT_COMMITTER_NAME: 'Example', GIT_COMMITTER_EMAIL: 'example@example.com',
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
}

let repoCount = 0
function newRepo(files = {}) {
  const repo = path.join(scratch, `repo-${++repoCount}`)
  fs.mkdirSync(repo, { recursive: true })
  git(repo, 'init', '--quiet', '-b', 'main')
  write(repo, { 'README.md': '# orders service\n', ...files })
  git(repo, 'add', '-A')
  git(repo, 'commit', '--quiet', '-m', 'initial')
  return repo
}
const git = (repo, ...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: 'pipe', env }).trim()
function write(repo, files) {
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true })
    fs.writeFileSync(path.join(repo, rel), body)
  }
}
function run(repo, ...args) { return runScript(SCRIPT, repo, ...args) }
function patterns(repo, ...args) { return runScript(PATTERNS, repo, ...args) }
function fitness(repo, ...args) { return runScript(FITNESS, repo, ...args) }
function runScript(script, repo, ...args) {
  const r = spawnSync(process.execPath, [script, ...args, '--repo', repo], { cwd: repo, env, encoding: 'utf8' })
  const json = r.status === 2 ? null : (() => { try { return JSON.parse(r.stdout) } catch { return r.stdout } })()
  return { status: r.status, json, stderr: r.stderr }
}

// An orders service with three approved patterns, one experimental and one competing proposal.
const pattern = (id, o = {}) => ({ schema: 'pattern/1', id, version: 1, name: id.replace(/-/g, ' '), category: 'api',
  status: 'approved', scope: ['src/api/**'], problem: `how ${id} is done`, constraints: [], owner: 'api-team',
  history: [{ version: 1, status: 'proposed', by: 'discovery', at: '2026-01-01' },
    { version: 1, status: 'approved', by: 'a reviewer', at: '2026-01-02' }], ...o })
const PAGINATION = pattern('cursor-pagination', {
  problem: 'Listing endpoints return large order sets and must paginate them',
  appliesWhen: ['a list endpoint can return more than one page'],
  constraints: [{ id: 'CP1', rule: 'paginate with an opaque cursor, never an offset', mandatory: true, check: 'judgment' },
    { id: 'CP2', rule: 'cap the page size at 100', mandatory: false, check: 'page-size-test' }],
  references: [{ path: 'src/api/orders.js', symbol: 'listOrders', why: 'the cursor is opaque and stable' }],
  conflicts: ['bulk-export'] })
function patternRepo(extra = {}) {
  const j = (v) => JSON.stringify(v, null, 2)
  return newRepo({
    'src/api/orders.js': 'export function listOrders(cursor) { return [] }\n',
    'src/jobs/sync.js': 'export function syncOrders() {}\n',
    'docs/notes.md': 'notes\n',
    '.masterdevs/patterns/cursor-pagination.json': j(PAGINATION),
    '.masterdevs/patterns/bulk-export.json': j(pattern('bulk-export', { scope: ['src/**'],
      problem: 'Exporting every order at once for finance', conflicts: ['cursor-pagination'] })),
    '.masterdevs/patterns/offset-pagination.json': j(pattern('offset-pagination', { status: 'proposed',
      problem: 'Listing endpoints paginate order sets with an offset', history: [{ version: 1, status: 'proposed', by: 'discovery', at: '2026-01-01' }] })),
    '.masterdevs/patterns/job-retries.json': j(pattern('job-retries', { status: 'experimental', scope: ['src/jobs/**'],
      problem: 'Background order sync retries', history: [{ version: 1, status: 'proposed', by: 'discovery', at: '2026-01-01' },
        { version: 1, status: 'experimental', by: 'a reviewer', at: '2026-01-02' }] })),
    ...extra,
  })
}

// Fitness rules run the repository's own tool. Here that tool is a tiny checker in the repository that
// prints `path:line: message` for each view that imports the database, the shape most linters print.
const CHECKER = `const fs = require('fs')
for (const f of process.argv.slice(2)) fs.readFileSync(f, 'utf8').split('\\n').forEach((l, i) => {
  if (l.includes("require('db')")) console.log(f + ':' + (i + 1) + ': views must not use the database directly')
})
`
const rule = (id, o = {}) => ({ schema: 'rule/1', id, version: 1, name: id.replace(/-/g, ' '), category: 'architecture',
  severity: 'high', mode: 'new', scope: ['src/views/**'], command: 'node tools/no-db.js {files}',
  remediation: 'Call a service in src/services/ instead.', ...o })
const NO_DB = rule('no-db-in-views', { examples: { pass: ['src/views/list.js'], fail: ['src/views/legacy.js'] } })
const LAYERING = pattern('service-layer', { scope: ['src/**'], problem: 'Views reach data only through services',
  constraints: [{ id: 'SL1', rule: 'a view never uses the database', mandatory: true, check: 'no-db-in-views' }] })
function fitnessRepo(extra = {}) {
  const j = (v) => JSON.stringify(v, null, 2)
  return newRepo({
    'tools/no-db.js': CHECKER,
    'src/views/list.js': "const orders = require('../services/orders')\n",
    'src/views/legacy.js': "const db = require('db')\nconst x = 1\n",
    'src/services/orders.js': "const db = require('db')\n",
    '.masterdevs/rules/no-db-in-views.json': j(NO_DB),
    '.masterdevs/patterns/service-layer.json': j(LAYERING),
    ...extra,
  })
}
const violation = (r, id) => r.json.records.find((x) => x.check === id)

// Decision review: a twelve-step plan for an orders service that holds five decisions, two of them
// needing a person. D3 rests on D1; D3's option A cannot be built with D1's option B.
const opt = (id, summary, o = {}) => ({ id, summary, components: ['orders'], benefits: 'b', drawbacks: 'd',
  failureModes: 'f', operations: 'o', compatibility: 'c', complexity: 'low', ...o })
const DEC = {
  D1: { id: 'D1', class: 'required', question: 'Where does an order total live?', why: 'every refund and report reads it',
    existing: 'computed in three places', options: [opt('A', 'store the total on the order row'), opt('B', 'compute the total on read')],
    recommended: 'A', evidence: ['src/orders.js:12 sums line items'], dependsOn: [], verify: 'the totals test',
    diagrams: [{ title: 'Order totals', kind: 'entity', shows: 'A', nodes: [{ id: 'order', label: 'Order', ref: 'src/orders.js' },
      { id: 'line', label: 'LineItem', inferred: true }], edges: [{ from: 'order', to: 'line', label: 'has' }] }] },
  D2: { id: 'D2', class: 'inherited', pattern: 'cursor-pagination', question: 'How does the order list page?', why: 'large lists',
    existing: 'no paging', options: [opt('A', 'an opaque cursor')], recommended: 'A', evidence: ['pattern cursor-pagination v1'] },
  D3: { id: 'D3', class: 'required', question: 'How does a refund change the total?', why: 'refunds must not drift',
    existing: 'refunds edit line items', options: [opt('A', 'update the stored total in the refund transaction', { excludes: ['D1:B'] }),
      opt('B', 'emit an event and recompute')], recommended: 'A', evidence: ['src/refunds.js:40'], dependsOn: ['D1'],
    diagrams: [{ title: 'Refund flow', kind: 'sequence', shows: 'A', nodes: [{ id: 'api', label: 'Refund API' }, { id: 'db', label: 'Orders table' }],
      edges: [{ from: 'api', to: 'db', label: 'UPDATE total' }] }] },
  D4: { id: 'D4', class: 'recommended', question: 'Cache the totals?', why: 'reports are slow', existing: 'no cache',
    options: [opt('A', 'no cache'), opt('B', 'a read-through cache')], recommended: 'A', evidence: ['reports run nightly'] },
  D5: { id: 'D5', class: 'informational', question: 'Totals use integer cents', why: 'as today', existing: 'cents',
    options: [opt('A', 'integer cents')], recommended: 'A', evidence: ['src/money.js'] },
}
const decisionPlan = (over = {}, extra = {}) => ({ summary: 'Store order totals and keep them right through refunds',
  steps: Array.from({ length: 12 }, (_, i) => ({ title: `step ${i + 1}`, files: ['src/orders.js'] })),
  decisions: Object.values({ ...DEC, ...over }).filter(Boolean), ...extra })
function decisionRun(plan = decisionPlan()) {
  const dir = fs.mkdtempSync(path.join(scratch, 'decide-'))
  fs.writeFileSync(path.join(dir, 'plan.json'), JSON.stringify(plan))
  return dir
}
const replan = (dir, plan) => fs.writeFileSync(path.join(dir, 'plan.json'), JSON.stringify(plan))
function decide(dir, ...args) {
  const r = spawnSync(process.execPath, [DECISIONS, ...args, '--run-dir', dir], { cwd: dir, env, encoding: 'utf8' })
  return { status: r.status, json: r.status === 2 ? null : JSON.parse(r.stdout), stderr: r.stderr }
}
function answer(dir, answers, final = true, by = 'a reviewer') {
  const file = path.join(dir, `answers-${Math.random().toString(36).slice(2)}.json`)
  fs.writeFileSync(file, JSON.stringify({ schema: 'answers/1', final, minutes: 3, answers }))
  return by ? decide(dir, 'answer', '--file', file, '--by', by) : decide(dir, 'answer', '--file', file)
}
const revs = (dir) => Object.fromEntries(JSON.parse(fs.readFileSync(path.join(dir, 'plan.json'), 'utf8')).decisions
  .map((d) => [d.id, (decisionsApi.planDecisions({ decisions: [d] })[0] || {}).rev]))
const stateOf = (dir) => Object.fromEntries(JSON.parse(fs.readFileSync(path.join(dir, 'decisions.json'), 'utf8')).decisions.map((e) => [e.id, e.state]))
const decisionsApi = await import(DECISIONS)
const decisionsPage = await import(path.join(ROOT, 'plugins/masterdevs/scripts/decisions-page.mjs'))
const sharedPage = await import(path.join(ROOT, 'plugins/masterdevs/scripts/page.mjs'))

const EVIDENCE = { schema: 'evidence/1', source: 'test', revision: 'abc123', testId: 'orders.test.js::totals',
  observation: 'total is 30 for two items', provenance: 'npm test', confidence: 'high' }
const check = (outcome, extra = {}) => ({ schema: 'verification/1', check: 'orders totals', revision: 'abc123',
  outcome, evidence: [EVIDENCE], ...extra })

const scenarios = []
function scenario(name, fn) {
  fn()
  scenarios.push(name)
  console.log(`✓ ${name}`)
}

try {
  scenario('with no harness.json only the decision review is on and only .masterdevs/** is protected', () => {
    const repo = newRepo()
    const r = run(repo, 'config')
    assert.equal(r.status, 0)
    for (const [c, v] of Object.entries(r.json.capabilities)) assert.equal(v, c === 'decisions', c)
    assert.deepEqual(r.json.protected, ['.masterdevs/**'])
    const off = run(newRepo({ '.masterdevs/harness.json': '{ "capabilities": { "decisions": false } }' }), 'config')
    assert.equal(off.status, 0)
    assert.equal(off.json.capabilities.decisions, false)
    assert.equal(validateConfig({ capabilities: { quality: true } }).capabilities.decisions, true)
  })

  scenario('every command runs when started through a symlinked plugin folder, as the installed plugin is', () => {
    const link = path.join(scratch, 'linked-plugin')
    fs.symlinkSync(path.join(ROOT, 'plugins/masterdevs'), link)
    const repo = newRepo()
    const viaLink = (name) => path.join(link, 'scripts', `${name}.mjs`)
    const cfg = runScript(viaLink('harness'), repo, 'config')
    assert.equal(cfg.status, 0)
    assert.equal(cfg.json.capabilities.decisions, true, 'the config printed nothing through the symlink')
    for (const name of ['harness', 'decisions', 'fitness', 'patterns', 'structure', 'conformance', 'maintenance', 'hygiene']) {
      const r = runScript(viaLink(name), repo, 'no-such-command')
      assert.equal(r.status, 2, `${name}.mjs exited ${r.status} through the symlink`)
      assert.match(r.stderr, new RegExp(`^${name}: `), `${name}.mjs said nothing through the symlink`)
    }
  })

  scenario('both feature skills show the review page for any required or recommended decision, not only a blocking one', () => {
    for (const doc of ['plugins/masterdevs/skills/feature/SKILL.md', 'plugins/masterdevs-codex/skills/masterdevs-feature/references/feature-loop.md']) {
      const text = fs.readFileSync(path.join(ROOT, doc), 'utf8')
      assert.match(text, /`byClass` has no `required` and no `recommended` decision and `contradictions` is empty/, doc)
      assert.match(text, /Otherwise, even when nothing blocks the build/, doc)
    }
  })

  scenario('both feature skills stop when the config prints nothing, instead of running with no capabilities', () => {
    for (const doc of ['plugins/masterdevs/skills/feature/SKILL.md', 'plugins/masterdevs-codex/skills/masterdevs-feature/references/feature-loop.md']) {
      const text = fs.readFileSync(path.join(ROOT, doc), 'utf8')
      assert.match(text, /No JSON at all means the command did not run: say so and stop\. Never go on with an empty or guessed `capabilities` object\./, doc)
    }
  })

  scenario('the config refuses unknown keys and capabilities, and keeps .masterdevs/** protected', () => {
    assert.throws(() => validateConfig({ capabilitys: {} }), /unknown key "capabilitys"/)
    assert.throws(() => validateConfig({ capabilities: { qualty: true } }), /unknown key "qualty"/)
    assert.throws(() => validateConfig({ capabilities: { quality: 'yes' } }), /true or false/)
    assert.throws(() => validateConfig({ version: 2 }), /"version" must be 1/)
    const cfg = validateConfig({ capabilities: { quality: true }, protected: ['tests/acceptance/**'] })
    assert.equal(cfg.capabilities.quality, true)
    assert.equal(cfg.capabilities.patterns, false)
    assert.deepEqual(cfg.protected, ['.masterdevs/**', 'tests/acceptance/**'])
    const repo = newRepo({ '.masterdevs/harness.json': '{ not json' })
    const r = run(repo, 'config')
    assert.equal(r.status, 2)
    assert.match(r.stderr, /^harness: .*not valid JSON/)
  })

  scenario('records are checked against their versioned shape, nested evidence included', () => {
    assert.deepEqual(validate('verification', check('passed')), [])
    assert.deepEqual(validate('verification', { ...check('passed'), schema: undefined }),
      ['verification.schema must be "verification/1"'])
    assert.ok(validate('verification', check('green')).includes('verification.outcome must be one of passed, failed, skipped, unavailable, uncertain, error'))
    const noObservation = check('passed', { evidence: [{ ...EVIDENCE, observation: undefined }] })
    assert.deepEqual(validate('verification', noObservation), ['verification.evidence[0].observation is missing'])
    // A field a newer writer adds does not make the record invalid for this reader.
    assert.deepEqual(validate('evidence', { ...EVIDENCE, addedLater: 1 }), [])
    const file = path.join(scratch, 'v.json')
    fs.writeFileSync(file, JSON.stringify(check('green')))
    assert.equal(run(scratch, 'validate', 'verification', file).status, 1)
  })

  scenario('missing evidence is never passed: no checks, a passed check without evidence, or one not passed', () => {
    assert.equal(overallOutcome([]).outcome, 'unavailable')
    assert.equal(overallOutcome(undefined).outcome, 'unavailable')
    assert.equal(overallOutcome([check('passed')]).outcome, 'passed')
    const bare = overallOutcome([check('passed', { evidence: [] })])
    assert.equal(bare.outcome, 'uncertain')
    assert.match(bare.reasons[0], /passed with no evidence/)
    assert.equal(overallOutcome([check('passed'), check('skipped')]).outcome, 'skipped')
    assert.equal(overallOutcome([check('passed'), check('unavailable'), check('failed')]).outcome, 'failed')
    // An advisory check does not decide the outcome.
    assert.equal(overallOutcome([check('passed'), check('failed', { mandatory: false })]).outcome, 'passed')
  })

  scenario('the execution record maps loop outcomes to a status, and not-proven is never completed', () => {
    const at = { head: 'aaa', configVersion: 1, now: 't0', id: 'run-1' }
    let rec = updateExecution(null, { ...at, checkpoint: 'research', tree: 't-1' })
    assert.deepEqual(validate('execution', rec), [])
    assert.equal(rec.status, 'running')
    assert.equal(rec.base, 'aaa')
    rec = updateExecution(rec, { ...at, outcome: 'awaiting-plan-approval' })
    assert.equal(rec.status, 'awaiting-approval')
    rec = updateExecution(rec, { ...at, head: 'bbb', checkpoint: 'build', tree: 't-2' })
    assert.equal(rec.status, 'running')
    assert.equal(rec.base, 'aaa')
    assert.deepEqual(rec.checkpoints.map((c) => c.label), ['research', 'build'])
    assert.equal(updateExecution(rec, { ...at, outcome: 'not-proven' }).status, 'needs-attention')
    assert.equal(updateExecution(rec, { ...at, outcome: 'something-new' }).status, 'needs-attention')
    assert.equal(updateExecution(rec, { ...at, outcome: 'error' }).status, 'failed')
    const done = updateExecution(rec, { ...at, outcome: 'passed' })
    assert.equal(done.status, 'completed')
    assert.throws(() => updateExecution(done, { ...at, checkpoint: 'again' }), /is completed; start a new run directory/)
  })

  scenario('a cancelled run stays cancelled, and a failed one may resume', () => {
    const at = { head: 'aaa', configVersion: 1, now: 't0', id: 'run-2' }
    const failed = updateExecution(updateExecution(null, at), { ...at, outcome: 'error' })
    assert.equal(updateExecution(failed, at).status, 'running')
    const cancelled = updateExecution(failed, { ...at, outcome: 'cancelled' })
    assert.equal(cancelled.status, 'cancelled')
    assert.throws(() => updateExecution(cancelled, at), /is cancelled/)
  })

  scenario('the protected check reports a protected file the build changed, and ignores the rest', () => {
    const repo = newRepo({ 'tests/acceptance/orders.test.js': 'expect(total).toBe(30)\n', 'src/orders.js': 'x\n',
      '.masterdevs/harness.json': JSON.stringify({ protected: ['tests/acceptance/**'] }) })
    const runDir = path.join(scratch, 'run-protected')
    assert.equal(run(repo, 'record', '--run-dir', runDir, '--checkpoint', 'build').status, 0)
    assert.deepEqual(run(repo, 'protected', '--run-dir', runDir).json.changed, [])
    write(repo, { 'src/orders.js': 'y\n', 'tests/acceptance/orders.test.js': 'expect(total).toBe(31)\n',
      '.masterdevs/new-rule.json': '{}' })
    const r = run(repo, 'protected', '--run-dir', runDir, '--since', 'build')
    assert.equal(r.status, 1)
    // Untracked and unstaged files both count: nothing was committed by the build.
    assert.deepEqual(r.json.changed, ['.masterdevs/new-rule.json', 'tests/acceptance/orders.test.js'])
    // The real index was not touched by the fingerprint.
    assert.equal(git(repo, 'diff', '--cached', '--name-only'), '')
  })

  scenario('a protected file named in an approved plan step is not reported', () => {
    const repo = newRepo({ 'tests/acceptance/orders.test.js': 'a\n',
      '.masterdevs/harness.json': JSON.stringify({ protected: ['tests/acceptance/**'] }) })
    const runDir = path.join(scratch, 'run-plan')
    run(repo, 'record', '--run-dir', runDir, '--checkpoint', 'build')
    write(repo, { 'tests/acceptance/orders.test.js': 'b\n' })
    const plan = path.join(runDir, 'plan.json')
    fs.writeFileSync(plan, JSON.stringify({ steps: [{ title: 'Fix totals', files: ['./tests/acceptance/orders.test.js (edit)'] }] }))
    assert.deepEqual(planFiles(JSON.parse(fs.readFileSync(plan, 'utf8'))), ['tests/acceptance/orders.test.js'])
    const r = run(repo, 'protected', '--run-dir', runDir, '--plan', plan)
    assert.equal(r.status, 0)
    assert.deepEqual(r.json.changed, [])
  })

  scenario('restore puts a rejected batch back exactly: edits undone, new files removed, deleted files back', () => {
    const repo = newRepo({ 'src/orders.js': 'v1\n', 'src/totals.js': 'keep\n' })
    write(repo, { 'src/draft.js': 'uncommitted before the batch\n' })
    const runDir = path.join(scratch, 'run-restore')
    run(repo, 'record', '--run-dir', runDir, '--checkpoint', 'quality-1')
    const head = git(repo, 'rev-parse', 'HEAD')
    write(repo, { 'src/orders.js': 'v2\n', 'src/new-helper.js': 'added by the batch\n' })
    fs.rmSync(path.join(repo, 'src/totals.js'))
    const changed = run(repo, 'changed', '--run-dir', runDir, '--since', 'quality-1').json.changes
    assert.deepEqual(changed, [{ status: 'A', file: 'src/new-helper.js' }, { status: 'M', file: 'src/orders.js' },
      { status: 'D', file: 'src/totals.js' }])
    const r = run(repo, 'restore', '--run-dir', runDir, '--to', 'quality-1')
    assert.equal(r.status, 0)
    assert.equal(fs.readFileSync(path.join(repo, 'src/orders.js'), 'utf8'), 'v1\n')
    assert.equal(fs.readFileSync(path.join(repo, 'src/totals.js'), 'utf8'), 'keep\n')
    assert.equal(fs.existsSync(path.join(repo, 'src/new-helper.js')), false)
    // Work that was there before the checkpoint survives; nothing was committed or staged.
    assert.equal(fs.readFileSync(path.join(repo, 'src/draft.js'), 'utf8'), 'uncommitted before the batch\n')
    assert.equal(git(repo, 'rev-parse', 'HEAD'), head)
    assert.equal(git(repo, 'diff', '--cached', '--name-only'), '')
    assert.deepEqual(run(repo, 'changed', '--run-dir', runDir, '--since', 'quality-1').json.changes, [])
    assert.equal(run(repo, 'restore', '--run-dir', runDir, '--to', 'nope').status, 2)
  })

  scenario('patterns: match returns the smallest relevant approved set; proposals and stray experiments stay out', () => {
    const repo = patternRepo()
    const r = patterns(repo, 'match', '--files', 'src/api/orders.js,docs/notes.md', '--text', 'paginate the order list endpoint')
    assert.equal(r.status, 0)
    const ids = r.json.matches.map((m) => m.id)
    assert.ok(ids.includes('cursor-pagination'), 'the approved pattern for these files is returned')
    assert.ok(!ids.includes('offset-pagination'), 'a competing proposal is never returned, however well it matches')
    assert.ok(!ids.includes('job-retries'), 'an experimental pattern applies only inside its own scope')
    const cp = r.json.matches.find((m) => m.id === 'cursor-pagination')
    assert.equal(cp.confidence, 'high')
    assert.deepEqual(cp.mandatory, ['CP1: paginate with an opaque cursor, never an offset'], 'only mandatory constraints are listed as mandatory')
    assert.deepEqual(r.json.uncovered, ['docs/notes.md'], 'files no approved pattern covers are named')
    const inJobs = patterns(repo, 'match', '--files', 'src/jobs/sync.js')
    assert.ok(inJobs.json.matches.some((m) => m.id === 'job-retries'), 'inside its scope the experiment applies')
    assert.equal(patterns(repo, 'match', '--files', 'src/api/orders.js', '--limit', '1').json.matches.length, 1)
  })

  scenario('patterns: the narrower scope governs a conflict; equal scopes go to a person', () => {
    const repo = patternRepo()
    const r = patterns(repo, 'match', '--files', 'src/api/orders.js')
    assert.deepEqual(r.json.conflicts, [{ between: ['bulk-export', 'cursor-pagination'], governs: 'cursor-pagination',
      why: 'cursor-pagination has the narrower scope for these files' }])
    const tie = patternRepo({ '.masterdevs/patterns/bulk-export.json': JSON.stringify(pattern('bulk-export', { conflicts: ['cursor-pagination'] })) })
    assert.equal(patterns(tie, 'match', '--files', 'src/api/orders.js').json.conflicts[0].governs, null)
  })

  scenario('patterns: only a person moves a pattern, and only along the lifecycle', () => {
    const repo = patternRepo()
    assert.equal(patterns(repo, 'status', 'offset-pagination', 'approved').status, 2, 'no --by, no move')
    assert.equal(patterns(repo, 'status', 'cursor-pagination', 'proposed', '--by', 'a reviewer').status, 2, 'approved never goes back')
    assert.equal(patterns(repo, 'status', 'cursor-pagination', 'deprecated', '--by', 'a reviewer').status, 2, 'deprecation names a replacement')
    const ok = patterns(repo, 'status', 'offset-pagination', 'rejected', '--by', 'a reviewer', '--note', 'cursor wins')
    assert.equal(ok.status, 0)
    assert.equal(ok.json.history.at(-1).by, 'a reviewer')
    // A new version starts again at proposed; until it is approved it carries no authority.
    const file = path.join(repo, '.masterdevs/patterns/cursor-pagination.json')
    write(repo, { '.masterdevs/patterns/cursor-pagination.json': JSON.stringify({ ...PAGINATION, version: 2 }) })
    assert.equal(patterns(repo, 'status', 'cursor-pagination', 'approved', '--by', 'a reviewer').status, 2, 'v2 is proposed first')
    assert.equal(patterns(repo, 'status', 'cursor-pagination', 'proposed', '--by', 'a reviewer').status, 0)
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).status, 'proposed')
    assert.ok(!patterns(repo, 'match', '--files', 'src/api/orders.js').json.matches.some((m) => m.id === 'cursor-pagination'))
    assert.equal(patterns(repo, 'status', 'cursor-pagination', 'approved', '--by', 'a reviewer').status, 0)
    assert.equal(patterns(repo, 'validate').status, 0, patterns(repo, 'validate').stderr)
  })

  scenario('patterns: an exception applies in its scope only, to its version only, and repeats prompt a rethink', () => {
    const repo = patternRepo()
    const grant = (scope) => patterns(repo, 'except', 'cursor-pagination', '--scope', scope, '--reason', 'finance export',
      '--alternative', 'offset paging', '--impact', 'slower deep pages', '--by', 'a reviewer', '--expires', '2999-01-01')
    const first = grant('src/api/export/**')
    assert.equal(first.status, 0)
    assert.equal(first.json.reconsider, null)
    const exOf = (files) => patterns(repo, 'match', '--files', files).json.matches.find((m) => m.id === 'cursor-pagination').exceptions
    assert.equal(exOf('src/api/export/all.js').length, 1, 'the exception covers its own scope')
    assert.equal(exOf('src/api/orders.js').length, 0, 'and nothing outside it')
    assert.match(grant('src/api/admin/**').json.reconsider, /2 live exceptions/)
    assert.equal(patterns(repo, 'except', 'offset-pagination', '--scope', 'x', '--reason', 'r', '--alternative', 'a',
      '--impact', 'i', '--by', 'p', '--expires', '2999-01-01').status, 2, 'no exception to a pattern that is not approved')
    // The pattern moves to v2: the v1 exception no longer applies, and validate says so.
    write(repo, { '.masterdevs/patterns/cursor-pagination.json': JSON.stringify({ ...PAGINATION, version: 2,
      history: [...PAGINATION.history, { version: 2, status: 'proposed', by: 'a reviewer', at: '2026-02-01' },
        { version: 2, status: 'approved', by: 'a reviewer', at: '2026-02-02' }] }) })
    assert.equal(exOf('src/api/export/all.js').length, 0)
    assert.ok(patterns(repo, 'validate').json.problems.some((p) => /granted against cursor-pagination v1, which is now v2/.test(p)))
  })

  scenario('patterns: an expired exception and broken references fail validation', () => {
    const repo = patternRepo({
      '.masterdevs/patterns/exceptions.json': JSON.stringify([{ schema: 'exception/1', pattern: 'cursor-pagination', version: 1,
        scope: ['src/api/old/**'], reason: 'r', alternative: 'a', impact: 'i', approver: 'a reviewer', granted: '2025-01-01', expires: '2025-06-01' }]),
      '.masterdevs/patterns/bulk-export.json': JSON.stringify(pattern('bulk-export', { scope: ['src/**'], related: ['no-such-pattern'],
        references: [{ path: 'src/gone.js', why: 'moved' }, { path: 'src/api/orders.js', symbol: 'renamedAway' }] })),
      '.masterdevs/patterns/job-retries.json': JSON.stringify(pattern('job-retries', { history: [{ version: 1, status: 'approved', by: '', at: '2026-01-01' }] })),
      '.masterdevs/patterns/offset-pagination.json': JSON.stringify(pattern('offset-pagination', { status: 'proposed', constraints: [{ id: 'X' }],
        history: [{ version: 1, status: 'rejected', by: 'a', at: '2026-01-01' }, { version: 1, status: 'proposed', by: 'b', at: '2026-01-02' }] })),
    })
    const r = patterns(repo, 'validate')
    assert.equal(r.status, 1)
    const has = (re) => assert.ok(r.json.problems.some((p) => re.test(p)), `expected a problem matching ${re}: ${r.json.problems.join(' | ')}`)
    has(/expired on 2025-06-01/)
    has(/reference src\/gone.js does not exist/)
    has(/no longer contains renamedAway/)
    has(/unknown pattern "no-such-pattern"/)
    has(/approved with no person recorded/)
    has(/moves from rejected to proposed/)
    has(/constraints\[0\] needs id, rule, mandatory/)
    assert.equal(patterns(patternRepo(), 'validate').status, 0, 'the healthy catalog validates')
  })

  scenario('patterns: a plan pins versions, and a pin that moved is reported, not silently re-read', () => {
    const repo = patternRepo()
    const plan = path.join(scratch, 'plan-pins.json')
    fs.writeFileSync(plan, JSON.stringify({ patterns: [{ id: 'cursor-pagination', version: 1, use: 'list endpoint' }] }))
    assert.deepEqual(patterns(repo, 'pins', '--plan', plan).json, { stale: [] })
    write(repo, { '.masterdevs/patterns/cursor-pagination.json': JSON.stringify({ ...PAGINATION, version: 2 }) })
    const r = patterns(repo, 'pins', '--plan', plan)
    assert.equal(r.status, 1)
    assert.deepEqual(r.json.stale, [{ id: 'cursor-pagination', pinned: 1, now: 2, status: 'approved' }])
    const show = patterns(repo, 'show', 'cursor-pagination')
    assert.match(show.json, /\*\*Must\*\* \(CP1\)/)
    assert.match(show.json, /checked by page-size-test/)
    assert.equal(patterns(repo, 'show', 'nope').status, 2)
    assert.equal(patterns(newRepo(), 'list').json.length, 0, 'a repository with no catalog has no patterns, not an error')
  })

  scenario('fitness: rules validate, and each example passes or fails the way its author said', () => {
    const repo = fitnessRepo()
    const ok = fitness(repo, 'validate', '--examples')
    assert.equal(ok.status, 0, JSON.stringify(ok.json))
    assert.deepEqual(ok.json.problems, [])
    assert.deepEqual(fitness(repo, 'list').json, [{ id: 'no-db-in-views', version: 1, name: 'no db in views', severity: 'high', mode: 'new' }])
    // A checker that flags every view is a false positive on the passing example.
    write(repo, { '.masterdevs/rules/no-db-in-views.json': JSON.stringify(rule('no-db-in-views', {
      command: 'node tools/noisy.js {files}', examples: NO_DB.examples })),
    'tools/noisy.js': "for (const f of process.argv.slice(2)) console.log(f + ':1: views must not use the database directly')\n" })
    const noisy = fitness(repo, 'validate', '--examples')
    assert.equal(noisy.status, 1)
    assert.match(noisy.json.problems.join('\n'), /src\/views\/list\.js should pass but has 1 violation/)
    // A checker that finds nothing cannot fail its failing example.
    write(repo, { '.masterdevs/rules/blind.json': JSON.stringify(rule('blind', { command: 'node -e "" {files}', examples: NO_DB.examples })) })
    assert.match(fitness(repo, 'validate', '--examples').json.problems.join('\n'), /blind\.json: example src\/views\/legacy\.js should fail but the rule found nothing/)
    fs.rmSync(path.join(repo, '.masterdevs/rules/blind.json'))
    // Shape problems: an unknown severity, a file named apart from its id, and a pattern that does not compile.
    write(repo, { '.masterdevs/rules/wrong-name.json': JSON.stringify(rule('other-id', { severity: 'urgent', linePattern: '(' })) })
    const bad = fitness(repo, 'validate').json.problems.join('\n')
    assert.match(bad, /severity must be one of/)
    assert.match(bad, /file name must be the id/)
    assert.match(bad, /linePattern does not compile/)
  })

  scenario('fitness: legacy violations a person accepted do not block; a new one does', () => {
    const repo = fitnessRepo()
    const first = fitness(repo, 'run')
    assert.equal(first.status, 1, 'with no baseline, the legacy view fails a mandatory rule')
    assert.deepEqual(first.json.blocking, ['no-db-in-views'])
    assert.equal(violation(first, 'no-db-in-views').kind, 'deterministic')
    assert.deepEqual(validate('verification', violation(first, 'no-db-in-views')), [])
    assert.equal(fitness(repo, 'baseline', '--rule', 'no-db-in-views').status, 2, 'only a named person accepts debt')
    const accepted = fitness(repo, 'baseline', '--rule', 'no-db-in-views', '--by', 'a reviewer')
    assert.deepEqual(accepted.json, { rule: 'no-db-in-views', accepted: 1 })
    const known = fitness(repo, 'run')
    assert.equal(known.status, 0, JSON.stringify(known.json))
    assert.equal(violation(known, 'no-db-in-views').baseline, 'preexisting')
    assert.equal(violation(known, 'no-db-in-views').violations.known, 1)
    // Known by file and message, not line: an edit above it does not make it new; a second copy is new.
    write(repo, { 'src/views/legacy.js': "// moved\nconst db = require('db')\n" })
    assert.equal(fitness(repo, 'run').status, 0)
    write(repo, { 'src/views/legacy.js': "const db = require('db')\nconst again = require('db')\n" })
    const twice = fitness(repo, 'run')
    assert.equal(twice.status, 1)
    assert.deepEqual([violation(twice, 'no-db-in-views').violations.known, violation(twice, 'no-db-in-views').violations.new], [1, 1])
    write(repo, { 'src/views/legacy.js': "const db = require('db')\n" })
    write(repo, { 'src/views/detail.js': "const db = require('db')\n" })
    const fresh = fitness(repo, 'run', '--files', 'src/views/detail.js,src/views/legacy.js')
    assert.equal(fresh.status, 1)
    const rec = violation(fresh, 'no-db-in-views')
    assert.equal(rec.baseline, 'new')
    assert.equal(rec.violations.new, 1)
    assert.match(rec.evidence[0].observation, /^src\/views\/detail\.js:1: views must not use/)
    assert.match(rec.rerun, /run --rule no-db-in-views --files src\/views\/detail\.js,src\/views\/legacy\.js/)
    assert.equal(rec.remediation, NO_DB.remediation)
    fs.rmSync(path.join(repo, 'src/views/legacy.js'))
    const gone = fitness(repo, 'run', '--files', 'src/views/list.js')
    assert.equal(gone.status, 0)
  })

  scenario('fitness: worsening mode fails only a file that gets more violations than it had', () => {
    const repo = fitnessRepo({ '.masterdevs/rules/no-db-in-views.json': JSON.stringify(rule('no-db-in-views', { mode: 'worsening' })) })
    fitness(repo, 'baseline', '--rule', 'no-db-in-views', '--by', 'a reviewer')
    // The same one violation, reworded by an edit above it, is not worse.
    write(repo, { 'src/views/legacy.js': "// moved\nconst db = require('db')\n" })
    assert.equal(fitness(repo, 'run', '--files', 'src/views/legacy.js').status, 0)
    write(repo, { 'src/views/legacy.js': "const db = require('db')\nconst db2 = require('db')\n" })
    const worse = fitness(repo, 'run', '--files', 'src/views/legacy.js')
    assert.equal(worse.status, 1)
    assert.equal(violation(worse, 'no-db-in-views').violations.failing, 2)
  })

  scenario('fitness: an exception on the approved pattern covers its file until it expires', () => {
    const ex = (expires) => JSON.stringify([{ schema: 'exception/1', pattern: 'service-layer', version: 1,
      scope: ['src/views/legacy.js'], reason: 'retired next quarter', alternative: 'leave it', impact: 'one view',
      approver: 'a reviewer', granted: '2026-01-01', expires }])
    const repo = fitnessRepo({ '.masterdevs/patterns/exceptions.json': ex('2999-01-01') })
    const r = fitness(repo, 'run')
    assert.equal(r.status, 0, JSON.stringify(r.json))
    assert.deepEqual(violation(r, 'no-db-in-views').violations.excepted, ['src/views/legacy.js: views must not use the database directly'])
    write(repo, { '.masterdevs/patterns/exceptions.json': ex('2020-01-01') })
    assert.equal(fitness(repo, 'run').status, 1, 'an expired exception covers nothing')
  })

  scenario('fitness: only an approved pattern with a mandatory constraint makes a rule block', () => {
    const backed = (o) => fitnessRepo({ '.masterdevs/patterns/service-layer.json': JSON.stringify({ ...LAYERING, ...o }) })
    const proposed = fitness(backed({ status: 'proposed' }), 'run')
    assert.equal(proposed.status, 0, 'a proposed pattern carries no authority')
    assert.equal(violation(proposed, 'no-db-in-views').mode, 'advisory')
    const optional = fitness(backed({ constraints: [{ ...LAYERING.constraints[0], mandatory: false }] }), 'run')
    assert.equal(optional.status, 0, 'an optional constraint never blocks')
    assert.equal(violation(optional, 'no-db-in-views').pattern, null)
    // An exception granted on another pattern does not excuse this one.
    const other = fitness(fitnessRepo({ '.masterdevs/patterns/exceptions.json': JSON.stringify([{ schema: 'exception/1',
      pattern: 'cursor-pagination', version: 1, scope: ['src/views/**'], reason: 'r', alternative: 'a', impact: 'i',
      approver: 'a reviewer', granted: '2026-01-01', expires: '2999-01-01' }]) }), 'run')
    assert.equal(other.status, 1)
    assert.equal(violation(other, 'no-db-in-views').pattern, 'service-layer v1')
  })

  scenario('fitness: a mandatory rule whose tool is missing is never passed', () => {
    const repo = fitnessRepo({ '.masterdevs/rules/no-db-in-views.json': JSON.stringify(rule('no-db-in-views', { command: 'no-such-tool-xyz {files}' })) })
    const r = fitness(repo, 'run')
    assert.equal(r.status, 1)
    assert.equal(r.json.outcome, 'unavailable')
    assert.equal(violation(r, 'no-db-in-views').outcome, 'unavailable')
    // A tool that crashes without naming a violation is an error, not a pass and not a violation.
    write(repo, { '.masterdevs/rules/no-db-in-views.json': JSON.stringify(rule('no-db-in-views', { command: 'node -e "process.exit(3)"' })) })
    assert.equal(violation(fitness(repo, 'run'), 'no-db-in-views').outcome, 'error')
  })

  scenario('fitness: a targeted run checks only changed files a rule governs, and a new rule needs no core edit', () => {
    const repo = fitnessRepo({ '.masterdevs/rules/no-todo.json': JSON.stringify(rule('no-todo', { scope: ['src/**'],
      adapter: 'exit', command: '! grep -n TODO {files}', severity: 'low', mode: 'enforce' })) })
    const outside = fitness(repo, 'run', '--files', 'README.md')
    assert.equal(outside.status, 0)
    assert.ok(outside.json.records.every((x) => x.outcome === 'skipped' && x.mandatory === false))
    // The new rule has no approved pattern behind it, so its enforce mode is capped at advisory.
    write(repo, { 'src/services/orders.js': '// TODO tidy\n' })
    const noisy = fitness(repo, 'run', '--files', 'src/services/orders.js')
    assert.equal(noisy.status, 0, 'an advisory rule informs and never blocks')
    const todo = violation(noisy, 'no-todo')
    assert.deepEqual([todo.outcome, todo.mode, todo.mandatory], ['failed', 'advisory', false])
    assert.equal(violation(noisy, 'no-db-in-views').outcome, 'skipped', 'services are outside the view rule')
    // --since reads the files changed after a loop checkpoint.
    const runDir = path.join(scratch, 'run-fitness')
    run(repo, 'record', '--run-dir', runDir, '--checkpoint', 'build')
    write(repo, { 'src/views/detail.js': "const db = require('db')\n" })
    const since = fitness(repo, 'run', '--run-dir', runDir, '--since', 'build', '--rule', 'no-db-in-views')
    assert.equal(since.status, 1)
    assert.match(violation(since, 'no-db-in-views').evidence[0].observation, /detail\.js/)
    assert.equal(fitness(repo, 'run', '--rule', 'nope').status, 2)
    // A command that always checks the whole repository counts only the files this change touched.
    write(repo, { '.masterdevs/rules/no-db-in-views.json': JSON.stringify(rule('no-db-in-views', { command: 'node tools/no-db.js src/views/legacy.js' })) })
    assert.equal(fitness(repo, 'run', '--files', 'src/views/list.js').status, 0, 'legacy.js is not part of this change')
    assert.equal(fitness(repo, 'run', '--files', 'src/views/legacy.js').status, 1)
  })

  scenario('fitness: a critical rule never hides behind a baseline', () => {
    const repo = fitnessRepo({ '.masterdevs/rules/no-db-in-views.json': JSON.stringify(rule('no-db-in-views', { severity: 'critical' })) })
    const refused = fitness(repo, 'baseline', '--rule', 'no-db-in-views', '--by', 'a reviewer')
    assert.equal(refused.status, 2)
    assert.match(refused.stderr, /critical/)
    write(repo, { '.masterdevs/rules/baseline.json': JSON.stringify({ 'no-db-in-views': { by: 'someone', at: '2026-01-01',
      violations: ['src/views/legacy.js::views must not use the database directly'] } }) })
    assert.equal(fitness(repo, 'run').status, 1, 'a hand-written baseline is ignored for a critical rule')
  })

  scenario('decisions: a twelve-step plan comes down to two questions; a pattern-settled one asks nobody', () => {
    const dir = decisionRun()
    const first = decide(dir, 'sync')
    assert.equal(first.status, 0)
    assert.equal(first.json.decisions, 5)
    assert.deepEqual(first.json.blocking, ['D1', 'D3'])
    assert.deepEqual(stateOf(dir), { D1: 'proposed', D2: 'approved', D3: 'proposed', D4: 'proposed', D5: 'proposed' })
    assert.equal(decide(dir, 'check').status, 1, 'the build waits for the required decisions')
    for (const e of JSON.parse(fs.readFileSync(path.join(dir, 'decisions.json'), 'utf8')).decisions) {
      assert.deepEqual(validate('decision', JSON.parse(JSON.stringify(e))), [], `${e.id} has the decision/1 shape`)
    }
    // A routine plan, with nothing a person must decide, needs no review at all.
    const routine = decisionRun(decisionPlan({ D1: null, D3: null }))
    decide(routine, 'sync')
    assert.equal(decide(routine, 'check').status, 0)
  })

  scenario('decisions: the page is a checklist — what to do first, each question with its answer, foundations first, agent text inert', () => {
    const evil = '</script><img src=x onerror=alert(1)>'
    const g = (title, shows) => ({ title, kind: 'flow', shows, nodes: [{ id: 'r', label: 'Report' }, { id: 'db', label: 'Orders table' }], edges: [{ from: 'r', to: 'db' }] })
    const dir = decisionRun(decisionPlan({ D4: { ...DEC.D4, question: evil, recommended: 'A',
      options: [opt('A', `no cache ${evil}`), opt('B', 'a read-through `cache`')],
      diagrams: [g('Reports today', 'current'), g('With a cache', 'B'), g('Recommended: No cache', 'A')] },
    D5: { ...DEC.D5, diagrams: [g('Money', 'a sentence about money')] } },
    { summary: `**What changes.** Totals are stored.\n\n- one\n- two ${evil}\n1. first` }))
    decide(dir, 'sync')
    assert.equal(decide(dir, 'page').status, 0)
    const html = fs.readFileSync(path.join(dir, 'decisions.html'), 'utf8')
    assert.ok(!html.includes('<img src=x'), 'agent text is escaped, in plain and in formatted text')
    assert.ok(!/<!doctype/i.test(html), 'an artifact page carries no document skeleton of its own')
    // The first thing on the page says what to do and what blocks the build.
    assert.ok(html.indexOf('class="todo"') < html.indexOf('class="card'), 'the instructions come before any question')
    assert.match(html, /<b>2 questions need your answer before the build can start<\/b>/)
    assert.match(html, /The other question goes ahead with its recommendation unless you change it/)
    // Questions to answer, foundations first; settled decisions folded away and not asked.
    assert.equal((html.match(/<article class="card/g) || []).length, 5)
    assert.equal((html.match(/class="btn approve"/g) || []).length, 3, 'only the three questions that ask get an Approve button')
    assert.ok(html.indexOf('id="d-D1"') < html.indexOf('id="d-D3"'), 'a decision comes after the one it rests on')
    const settledAt = html.indexOf('<details class="settled">')
    assert.ok(settledAt > html.indexOf('id="d-D4"') && html.indexOf('id="d-D2"') > settledAt && html.indexOf('id="d-D5"') > settledAt,
      'settled decisions sit in their own closed section after the questions')
    assert.match(html, /Settled by the approved pattern cursor-pagination<\/span>an opaque cursor/)
    assert.match(html, /<span class="say">Recommended<\/span>store the total on the order row/, 'the recommendation is shown in words, not by its id')
    assert.match(html, /a read-through <code>cache<\/code>/, 'option text keeps its code formatting')
    // The plan summary is folded and formatted.
    assert.match(html, /<details class="about card"><summary>About this plan \(12 steps\)<\/summary><div class="md"><p><b>What changes\.<\/b> Totals are stored\.<\/p><ul><li>one<\/li>/)
    assert.match(html, /<\/ul><ol><li>first<\/li><\/ol>/)
    // One button sends; the reasons and diagrams are under each question.
    assert.equal((html.match(/<button type="button" class="btn primary" id="send">Send answers<\/button>/g) || []).length, 1)
    assert.ok(!/id="draft"|id="copy"|One at a time/.test(html), 'no second send button and no second navigation mode')
    assert.match(html, /<pre class="mermaid">erDiagram/)
    assert.match(html, /<pre class="mermaid">sequenceDiagram/)
    // The recommended answer's diagram shows under it, before the buttons; today's folds into the details.
    const card = (id) => html.slice(html.indexOf(`id="d-${id}"`), html.indexOf('</article>', html.indexOf(`id="d-${id}"`)))
    const d1 = card('D1')
    assert.ok(d1.indexOf('Order totals</figcaption>') > d1.indexOf('class="rec"') && d1.indexOf('Order totals</figcaption>') < d1.indexOf('class="btn approve"'),
      'the recommended option is drawn under its answer, without a click')
    const d4 = card('D4')
    const folded = d4.indexOf('<details class="more">')
    assert.ok(d4.indexOf('Reports today') > folded && d4.indexOf('Option B: With a cache') > folded, "today and another option fold into the details")
    assert.ok(d4.indexOf('<figcaption>No cache</figcaption>') > 0 && d4.indexOf('<figcaption>No cache</figcaption>') < folded)
    assert.ok(!/Recommended:/.test(d4), 'the answer above already says it is recommended; the diagram title does not repeat it')
    assert.ok(!/Option a sentence/.test(card('D5')) && card('D5').indexOf('Money') < card('D5').indexOf('<details class="more">'),
      'a diagram that names no option is shown, untagged, when the recommendation has none')
    assert.match(html, /LineItem_inferred \{/, 'an inferred part is labelled in the diagram')
    assert.match(html, /<b>LineItem<\/b> <span class="tag">inferred<\/span>/, 'and in its parts list')
    assert.match(html, /<code>src\/orders\.js<\/code>/, 'a part names where it is in the code')
    assert.match(html, /A note for the architect \(not an answer\)/)
    const data = JSON.parse(html.match(/<script id="data" type="application\/json">(.*?)<\/script>/)[1])
    assert.deepEqual(data.decisions.map((d) => d.id), ['D1', 'D3', 'D4', 'D2', 'D5'])
    assert.ok(!sharedPage.jsonForScript({ id: '</script><img src=x>' }).includes('</script>'), 'agent text cannot close the data script')
    assert.deepEqual(data.decisions.map((d) => [d.asks, d.required, d.done]),
      [[true, true, false], [true, true, false], [true, false, false], [false, false, true], [false, false, false]])
    assert.deepEqual(decisionsPage.ordered([{ id: 'X', class: 'required', dependsOn: ['Y'] }, { id: 'Y', class: 'recommended' }])
      .map((d) => d.id), ['Y', 'X'], 'a foundation comes first even from a later class')
    const flow = sharedPage.mermaidOf({ kind: 'flow', nodes: [{ id: 'a', url: 'https://example.test/a' }, { id: 'b', url: 'javascript:alert(1)' }],
      edges: [{ from: 'a', to: 'b', inferred: true }] })
    assert.match(flow, /-\.->/, 'an inferred link is drawn dashed')
    assert.equal((flow.match(/ click /g) || []).length, 1, 'only an https address becomes a diagram link')
    decide(dir, 'page', '--standalone', '--out', path.join(dir, 'local.html'))
    const local = fs.readFileSync(path.join(dir, 'local.html'), 'utf8')
    assert.match(local, /^<!doctype html>[\s\S]*mermaid@10\.9\.1/)
    assert.match(local, /id="send">Copy answers<\/button>/, 'a standalone page has no artifact database, so its one button copies')
    // A plan with no required question says so first.
    const easy = decisionRun(decisionPlan({ D1: null, D3: null }))
    decide(easy, 'sync')
    decide(easy, 'page')
    assert.match(fs.readFileSync(path.join(easy, 'decisions.html'), 'utf8'), /<b>Nothing blocks the build\.<\/b> The question below goes ahead with its recommendation/)
  })

  scenario('decisions: the page approves the rest in one press, never a required question, and sends only complete answers', () => {
    const ds = [{ id: 'R', rev: 'r1', asks: true, required: true, done: false }, { id: 'S', rev: 's1', asks: true, required: false, done: false },
      { id: 'T', rev: 't1', asks: true, required: false, done: false }, { id: 'U', rev: 'u1', asks: true, required: false, done: true },
      { id: 'I', rev: 'i1', asks: false, required: false, done: false }]
    const answers = { T: { action: 'select', option: 'B' } }
    assert.deepEqual(decisionsPage.openOf(ds, answers).map((d) => d.id), ['R', 'S'], 'answered, earlier-approved and settled ones are not open')
    assert.equal(decisionsPage.approveRest(ds, answers), 1)
    assert.deepEqual(Object.fromEntries(Object.entries(answers).map(([k, v]) => [k, v.action])), { T: 'select', S: 'approve' },
      'a required question and an answer already given are left alone')
    answers.R = { action: 'constrain', comment: 'keep it small' }
    answers.I = { comment: 'fine' }
    const p = decisionsPage.payloadOf(ds, answers, true, 2)
    assert.deepEqual(p, { schema: 'answers/1', final: true, minutes: 2, answers: [
      { id: 'R', rev: 'r1', action: 'comment', comment: 'keep it small' },
      { id: 'S', rev: 's1', action: 'approve' },
      { id: 'T', rev: 't1', action: 'select', option: 'B' },
      { id: 'I', rev: 'i1', action: 'comment', comment: 'fine' }] }, 'a constraint with no text goes as its comment only')
    answers.R.text = 'under 50 lines'
    assert.deepEqual(decisionsPage.payloadOf(ds, answers, true, 2).answers[0], { id: 'R', rev: 'r1', action: 'constrain', text: 'under 50 lines', comment: 'keep it small' })
    assert.equal(decisionsPage.openOf(ds, { R: { action: 'select' } }).some((d) => d.id === 'R'), true, 'choosing another option needs the option')
    // The page script runs this same code.
    const dir = decisionRun()
    decide(dir, 'sync')
    decide(dir, 'page')
    const html = fs.readFileSync(path.join(dir, 'decisions.html'), 'utf8')
    for (const f of ['openOf', 'approveRest', 'payloadOf']) assert.ok(html.includes(String(decisionsPage[f])), `the page runs ${f}`)
  })

  scenario('review pages: one button switches light and dark, keeps the choice, and follows the host', () => {
    const html = sharedPage.pageHtml({ title: 'Review', body: '', data: {}, client: '' })
    assert.equal((html.match(/id="theme"/g) || []).length, 1, 'every review page has one theme button')
    const src = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).find((s) => s.includes('review-theme'))
    assert.ok(src, 'the page carries the theme script')
    // A small stand-in for the browser: only what the script touches.
    const boot = ({ osDark = false, kept = null } = {}) => {
      const attrs = {}, store = kept ? { 'review-theme': kept } : {}, watchers = [], clicks = []
      const root = { getAttribute: (k) => attrs[k] ?? null, setAttribute: (k, v) => { attrs[k] = v; watchers.forEach((f) => f()) } }
      const button = { textContent: '', state: {}, setAttribute(k, v) { this.state[k] = v }, addEventListener: (e, f) => clicks.push(f) }
      const win = { document: { documentElement: root, getElementById: () => button },
        matchMedia: () => ({ matches: osDark, addEventListener() {} }),
        localStorage: { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = v } },
        MutationObserver: function (f) { this.observe = () => watchers.push(f) } }
      new Function(...Object.keys(win), 'window', src)(...Object.values(win), win)
      return { root, attrs, store, button, click: () => clicks.forEach((f) => f()) }
    }
    const light = boot()
    assert.equal(light.button.textContent, 'Dark mode', 'a light page offers dark mode')
    assert.equal(light.button.state['aria-pressed'], 'false')
    light.click()
    assert.equal(light.attrs['data-theme'], 'dark')
    assert.equal(light.store['review-theme'], 'dark', 'the choice is kept in this browser')
    assert.equal(light.button.textContent, 'Light mode')
    light.click()
    assert.equal(light.attrs['data-theme'], 'light', 'a second press goes back')
    assert.equal(boot({ osDark: true }).button.textContent, 'Light mode', 'a dark system setting starts dark')
    const kept = boot({ kept: 'dark' })
    assert.equal(kept.attrs['data-theme'], 'dark', 'a kept choice applies when the page opens')
    assert.equal(kept.button.textContent, 'Light mode')
    const hosted = boot()
    hosted.root.setAttribute('data-theme', 'dark')
    assert.equal(hosted.button.textContent, 'Light mode', 'the label follows a theme the host sets')
    sharedPage.pageHtml({ title: 'Review', body: '', data: {}, client: '' }, { standalone: true })
      .includes('window.drawDiagrams = function') || assert.fail('a standalone page draws its diagrams again in the new colors')
  })

  scenario('decisions: approvals unblock the build, a draft or a comment approves nothing, and the build gets the choices', () => {
    const dir = decisionRun()
    decide(dir, 'sync')
    const r = revs(dir)
    assert.equal(answer(dir, [{ id: 'D1', rev: r.D1, action: 'approve' }], false).status, 0)
    assert.equal(stateOf(dir).D1, 'proposed', 'a draft changes no state')
    answer(dir, [{ id: 'D1', rev: r.D1, action: 'comment', comment: 'looks right' }])
    assert.equal(stateOf(dir).D1, 'proposed', 'a comment is not an approval')
    assert.equal(answer(dir, [{ id: 'D1', rev: r.D1, action: 'approve' }], true, null).status, 2, 'only a named person decides')
    const done = answer(dir, [{ id: 'D1', rev: r.D1, action: 'approve' },
      { id: 'D3', rev: r.D3, action: 'constrain', text: 'one transaction per refund' }])
    assert.equal(done.status, 0)
    assert.deepEqual(done.json.blocking, [])
    assert.deepEqual(done.json.revise, [], 'approving what the plan says needs no revision')
    assert.equal(done.json.reviewMinutes, 9)
    assert.equal(decide(dir, 'check').status, 0)
    const h = decide(dir, 'handoff').json
    const d3 = h.find((x) => x.id === 'D3')
    assert.equal(d3.chosen, 'A: update the stored total in the refund transaction')
    assert.deepEqual(d3.constraints, ['one transaction per refund'])
    assert.deepEqual(d3.notThese, ['B: emit an event and recompute'])
    assert.equal(h.find((x) => x.id === 'D4').state, 'proposed', 'an unanswered recommendation goes with its recommendation')
    assert.ok(!h.some((x) => x.id === 'D5'), 'information needs no handoff')
    assert.equal(h.find((x) => x.id === 'D1').verify, 'the totals test')
  })

  scenario('decisions: choosing another option revises the plan, and only the decisions resting on it reopen', () => {
    const dir = decisionRun()
    decide(dir, 'sync')
    let r = revs(dir)
    answer(dir, [{ id: 'D1', rev: r.D1, action: 'approve' }, { id: 'D3', rev: r.D3, action: 'approve' },
      { id: 'D4', rev: r.D4, action: 'approve' }])
    const chose = answer(dir, [{ id: 'D1', rev: r.D1, action: 'select', option: 'B' }])
    assert.equal(chose.status, 0)
    assert.equal(chose.json.revise.length, 1)
    assert.match(chose.json.revise[0], /^D1 .*build option B — compute the total on read — instead of A/)
    assert.deepEqual(chose.json.blocking, ['D1'], 'the build waits for the revised plan')
    // An answer given to the decision before this revision is refused.
    replan(dir, decisionPlan({ D1: { ...DEC.D1, recommended: 'B', diagrams: [{ ...DEC.D1.diagrams[0], shows: 'B' }] } }))
    const s = decide(dir, 'sync').json
    assert.deepEqual(stateOf(dir), { D1: 'approved', D2: 'approved', D3: 'stale', D4: 'approved', D5: 'proposed' })
    assert.deepEqual(s.blocking, ['D3'])
    const late = answer(dir, [{ id: 'D1', rev: r.D1, action: 'approve' }])
    assert.equal(late.status, 1)
    assert.match(late.json.refused[0].why, /changed since this answer/)
    // Re-approving D3's option A now contradicts D1's option B: reconciliation stops.
    r = revs(dir)
    const clash = answer(dir, [{ id: 'D3', rev: r.D3, action: 'approve' }])
    assert.equal(clash.json.contradictions[0].kind, 'excludes')
    assert.equal(decide(dir, 'check').status, 1)
    // A decision the plan no longer holds is kept, as superseded.
    replan(dir, decisionPlan({ D1: { ...DEC.D1, recommended: 'B' }, D4: null }))
    decide(dir, 'sync')
    assert.equal(stateOf(dir).D4, 'superseded')
  })

  scenario('decisions: a question or a redesign goes to the Architect and reopens on its answer; cycles and missing files stop', () => {
    const dir = decisionRun()
    decide(dir, 'sync')
    const r = revs(dir)
    const asked = answer(dir, [{ id: 'D4', rev: r.D4, action: 'clarify', text: 'how slow are reports today?' }])
    assert.match(asked.json.revise[0], /^D4 .*asks — how slow are reports today\?.*clarifications/)
    assert.equal(answer(dir, [{ id: 'D4', rev: r.D4, action: 'clarify' }]).status, 1, 'a question needs text')
    assert.ok(decide(dir, 'check').json.blocking.includes('D4'), 'a decision sent back waits for its answer')
    replan(dir, decisionPlan({ D4: { ...DEC.D4, clarifications: [{ question: 'how slow are reports today?', answer: '40 s' }] } }))
    decide(dir, 'sync')
    assert.equal(stateOf(dir).D4, 'proposed')
    const cyc = decisionRun(decisionPlan({ D1: { ...DEC.D1, dependsOn: ['D3'] } }))
    decide(cyc, 'sync')
    assert.equal(decide(cyc, 'check').json.contradictions[0].kind, 'cycle')
    const empty = fs.mkdtempSync(path.join(scratch, 'decide-empty-'))
    assert.equal(decide(empty, 'sync').status, 2, 'no plan.json is a usage error')
    assert.equal(decide(decisionRun(), 'check').status, 2, 'no decisions.json yet is a usage error, not a pass')
  })

  scenario('decisions: a changed answer is looked at again, a broken foundation stops the build, and a delegated decision names no choice', () => {
    const dir = decisionRun(decisionPlan({ D2: { ...DEC.D2, pattern: undefined } }))
    decide(dir, 'sync')
    assert.equal(stateOf(dir).D2, 'proposed', 'an inherited decision with no pattern is not approved')
    let r = revs(dir)
    assert.match(answer(dir, [{ id: 'D1', rev: r.D1, action: 'select', option: 'Z' }]).json.refused[0].why, /no option "Z"/)
    answer(dir, [{ id: 'D1', rev: r.D1, action: 'approve' }, { id: 'D4', rev: r.D4, action: 'reject' }])
    replan(dir, decisionPlan({ D1: { ...DEC.D1, recommended: 'B' }, D4: { ...DEC.D4, recommended: 'B' } }))
    decide(dir, 'sync')
    assert.equal(stateOf(dir).D1, 'stale', 'the Architect changed an approved choice')
    assert.equal(stateOf(dir).D4, 'proposed', 'a rejected decision with a new recommendation is asked again')
    const fresh = decisionRun()
    decide(fresh, 'sync')
    r = revs(fresh)
    const out = answer(fresh, [{ id: 'D1', rev: r.D1, action: 'reject' }, { id: 'D3', rev: r.D3, action: 'approve' },
      { id: 'D4', rev: r.D4, action: 'delegate' }])
    assert.ok(out.json.contradictions.some((c) => c.kind === 'foundation' && c.ids.join() === 'D3,D1'), 'D3 rests on a rejected D1')
    const d4 = decide(fresh, 'handoff').json.find((x) => x.id === 'D4')
    assert.equal(d4.state, 'delegated')
    assert.equal(d4.chosen, undefined, 'a delegated decision leaves the choice to the build')
    const lost = decisionRun(decisionPlan({ D3: { ...DEC.D3, dependsOn: ['D9'] } }))
    decide(lost, 'sync')
    assert.ok(decide(lost, 'check').json.contradictions.some((c) => c.kind === 'missing' && c.ids.join() === 'D3,D9'))
  })

  scenario('record writes a valid execution.json; protected without a checkpoint is a usage error', () => {
    const repo = newRepo()
    const runDir = path.join(scratch, 'run-record')
    assert.equal(run(repo, 'record', '--run-dir', runDir).status, 0)
    const rec = JSON.parse(fs.readFileSync(path.join(runDir, 'execution.json'), 'utf8'))
    assert.deepEqual(validate('execution', rec), [])
    assert.equal(rec.base, git(repo, 'rev-parse', 'HEAD'))
    assert.equal(rec.id, 'run-record')
    const r = run(repo, 'protected', '--run-dir', runDir)
    assert.equal(r.status, 2)
    assert.match(r.stderr, /no checkpoint with a fingerprint/)
    assert.equal(run(repo, 'nonsense').status, 2)
  })

  console.log(`\n${scenarios.length}/${scenarios.length} scenarios passed`)
} catch (e) {
  console.error(`\n✗ scenario ${scenarios.length + 1} failed: ${e.message}`)
  process.exitCode = 1
} finally {
  fs.rmSync(scratch, { recursive: true, force: true })
}
