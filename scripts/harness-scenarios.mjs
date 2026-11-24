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
  scenario('with no harness.json every capability is off and only .masterdevs/** is protected', () => {
    const repo = newRepo()
    const r = run(repo, 'config')
    assert.equal(r.status, 0)
    assert.ok(Object.values(r.json.capabilities).every((v) => v === false))
    assert.deepEqual(r.json.protected, ['.masterdevs/**'])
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
