#!/usr/bin/env node

// Fast, model-free regression checks for maintenance.mjs: which files a scan reads, one inventory item per
// cause across scans, the order of work and its limits, what a fix run came to, a change checked against the
// latest target, and the health report. The fixture is a small orders service with a busy orders module, an
// active feature branch, and a deprecated paging pattern. The quality pass's answers are written by hand
// here: these scenarios test the decisions around the model, not the model.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SCRIPT = path.join(ROOT, 'plugins/masterdevs/scripts/maintenance.mjs')
const M = await import(SCRIPT)
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'masterdevs-maintenance-'))
const env = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Example', GIT_AUTHOR_EMAIL: 'example@example.com',
  GIT_COMMITTER_NAME: 'Example', GIT_COMMITTER_EMAIL: 'example@example.com',
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
}
const NOW = '2026-06-01T12:00:00Z'
const DAY = 86400000

const git = (repo, ...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: 'pipe', env }).trim()
const commitAt = (repo, date, message, ...files) => {
  git(repo, 'add', '--', ...files)
  execFileSync('git', ['commit', '-q', '-m', message], { cwd: repo, stdio: 'pipe', env: { ...env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } })
}
function write(dir, files) {
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true })
    fs.writeFileSync(path.join(dir, rel), typeof body === 'string' ? body : JSON.stringify(body, null, 2) + '\n')
  }
}
const run = (cwd, ...args) => {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { cwd, env, encoding: 'utf8' })
  return { status: r.status, json: (() => { try { return JSON.parse(r.stdout) } catch { return null } })(), stderr: r.stderr }
}

// ── The fixture ─────────────────────────────────────────────────────────────

const repo = path.join(scratch, 'orders')
fs.mkdirSync(repo)
git(repo, 'init', '-q', '-b', 'main')
write(repo, {
  '.masterdevs/harness.json': { version: 1, capabilities: { maintenance: true } },
  '.masterdevs/maintenance.json': { version: 1, limits: { scanFiles: 4, files: 2, lines: 40 } },
  '.masterdevs/patterns/offset-paging.json': { id: 'offset-paging', version: 1, status: 'deprecated', replacedBy: 'cursor-paging', scope: ['src/legacy.js'] },
  '.masterdevs/patterns/cursor-paging.json': { id: 'cursor-paging', version: 1, status: 'approved', scope: ['src/orders.js'] },
  'README.md': '# Orders\n',
  'src/orders.js': 'export const list = (q) => q.limit\n',
  'src/pricing.js': 'export const total = (o) => o.items.reduce((n, i) => n + i.price, 0)\n',
  'src/legacy.js': 'export const page = (n) => n * 20\n',
  'src/util.js': 'export const unused = () => 1\n',
  'tests/orders.test.js': "import { list } from '../src/orders.js'\n",
})
commitAt(repo, '2026-02-01T10:00:00Z', 'start', '.')
for (const [i, date] of ['2026-04-02', '2026-04-20', '2026-05-05', '2026-05-20'].entries()) {
  write(repo, { 'src/orders.js': `export const list = (q) => q.limit // ${i}\n` })
  commitAt(repo, `${date}T10:00:00Z`, `orders ${i}`, 'src/orders.js')
}
write(repo, { 'src/util.js': 'export const unused = () => 2\n' })
commitAt(repo, '2026-05-30T10:00:00Z', 'util', 'src/util.js')
// Feature work in progress on pricing, and an old branch nobody has touched for months.
git(repo, 'checkout', '-q', '-b', 'feature/discount')
write(repo, { 'src/pricing.js': 'export const total = (o) => 0\n' })
commitAt(repo, '2026-05-28T10:00:00Z', 'discount', 'src/pricing.js')
git(repo, 'checkout', '-q', 'main')
git(repo, 'checkout', '-q', '-b', 'feature/old')
write(repo, { 'src/legacy.js': 'export const page = (n) => n * 25\n' })
commitAt(repo, '2026-02-15T10:00:00Z', 'old', 'src/legacy.js')
git(repo, 'checkout', '-q', 'main')
// The target moves in its own worktree while a maintenance branch does the work.
const mainWt = path.join(scratch, 'main-wt')
git(repo, 'checkout', '-q', '-b', 'maintenance/work')
git(repo, 'worktree', 'add', '-q', mainWt, 'main')

const INV = path.join(scratch, 'inventory.json')
const m = (...args) => run(repo, ...args, '--inventory', INV, '--now', NOW, '--target', 'main')
const finding = (id, file, extra = {}) => ({ id, category: 'Simplicity', severity: 'medium', confidence: 'high', risk: 'low',
  location: `${file}:1`, evidence: `${file}:1 repeats a rule`, remediation: 'reuse the shared rule', rootCause: `${file} repeats a rule`,
  autonomous: true, effort: 'small', ...extra })
const doc = (open, escalated = [], extra = {}) => ({ quality: { rounds: 1, open, escalated, batches: [], ...extra }, verifyPassed: true })
const changes = (name, body) => {
  const dir = path.join(scratch, name)
  write(dir, { 'changes.json': body })
  return dir
}
const scan = (findings, ...scope) => {
  assert.equal(m('scope', ...scope).status, 0)
  const file = path.join(scratch, `scan-${Math.random().toString(36).slice(2)}.json`)
  fs.writeFileSync(file, JSON.stringify(findings))
  return m('ingest', '--file', file)
}
const inventory = () => JSON.parse(fs.readFileSync(INV, 'utf8'))
const item = (id) => inventory().items.find((i) => i.id === id)
const idFor = (rootCause) => inventory().items.find((i) => i.rootCause === rootCause).id

// Items for the scenarios that call the functions directly.
const debt = (id, extra = {}) => ({ schema: 'debt/1', id, category: 'Simplicity', rootCause: id, files: [`src/${id}.js`], location: `src/${id}.js:1`,
  evidence: '', remediation: '', severity: 'medium', confidence: 'high', effort: 'small', risk: 'low', status: 'open', recurrences: 1,
  attempts: 0, firstSeen: { at: NOW, revision: 'r' }, lastSeen: { at: NOW, revision: 'r' }, history: [], ...extra })
const ago = (days) => new Date(Date.parse(NOW) - days * DAY).toISOString()
const NOW_MS = Date.parse(NOW)
const TARGET = { ref: 'main', rev: 'r' }
const nextOf = (items, cfg = {}, extra = {}) => M.next({ items, scans: [] }, M.validateConfig(cfg), { target: TARGET, branches: [], churn: new Map(), now: NOW_MS, ...extra })

const scenarios = []
function scenario(name, fn) {
  fn()
  scenarios.push(name)
  console.log(`✓ ${name}`)
}

try {
  scenario('maintenance: off unless the repository turns it on, and its limits are checked', () => {
    write(repo, { '.masterdevs/harness.json': { version: 1, capabilities: {} } })
    const off = m('scope', '--mode', 'full')
    assert.equal(off.status, 2)
    assert.match(off.stderr, /maintenance is off/)
    assert.equal(m('next').status, 2)
    git(repo, 'checkout', '-q', '--', '.masterdevs/harness.json')
    assert.throws(() => M.validateConfig({ allowRisk: 'high' }), /high risk is always a proposal/)
    assert.throws(() => M.validateConfig({ budget: 1 }), /unknown key "budget"/)
    assert.throws(() => M.validateConfig({ limits: { files: -1 } }), /limits.files must be a whole number/)
    assert.throws(() => M.validateConfig({ limits: { reviewers: 1 } }), /unknown key "reviewers"/)
    assert.throws(() => M.validateConfig({ freezes: [{ from: 'soon', to: '2026-01-01' }] }), /freezes/)
    assert.throws(() => M.validateConfig({ deliver: 'merge' }), /deliver/)
    const cfg = M.validateConfig({ limits: { files: 3 } })
    assert.equal(cfg.limits.files, 3)
    assert.equal(cfg.limits.openTasks, 2, 'a limit left out keeps its default')
    assert.equal(cfg.allowRisk, 'low')
    assert.equal(cfg.deliver, 'branch', 'nothing is pushed unless the repository asks for it')
  })

  scenario('scope: the most-changed files first, a capped scan says what it left out, and each mode picks its files', () => {
    const hot = m('scope', '--mode', 'hotspot').json
    assert.deepEqual(hot.files, ['src/orders.js', 'src/util.js'])
    assert.equal(hot.dropped, 0)
    const full = m('scope', '--mode', 'full').json
    assert.equal(full.files.length, 4)
    assert.equal(full.files[0], 'src/orders.js')
    assert.ok(full.dropped > 0, 'the cap is reported, never silent')
    assert.ok(!full.files.some((f) => f.startsWith('.masterdevs/')), 'the rules are never scanned as debt')
    assert.deepEqual(m('scope', '--mode', 'module', '--path', 'src/legacy.js').json.files, ['src/legacy.js'])
    assert.equal(m('scope', '--mode', 'module').status, 2)
    assert.deepEqual(m('scope', '--mode', 'deprecated').json.files, ['src/legacy.js'])
    assert.deepEqual(m('scope', '--mode', 'recent', '--days', '7').json.files, ['src/util.js'])
    assert.equal(m('scope', '--mode', 'everything').status, 2)
    assert.match(hot.brief, /Healthy code is a valid result/)
    assert.match(hot.brief, /Files: src\/orders.js, src\/util.js/)
    assert.equal(hot.revision, git(repo, 'rev-parse', 'main'))
  })

  scenario('ingest: one item per cause across scans; a cause not found again is closed; informational is dropped', () => {
    fs.rmSync(INV, { force: true })
    const first = scan(doc([finding('Q1', 'src/orders.js'), finding('Q2', 'src/util.js', { rootCause: 'unused export' }),
      finding('Q3', 'src/orders.js', { severity: 'informational', rootCause: 'a note' })]), '--mode', 'module', '--path', 'src/**')
    assert.equal(first.status, 0)
    assert.equal(first.json.added.length, 2)
    const a = idFor('src/orders.js repeats a rule')
    const b = idFor('unused export')
    assert.match(a, /^D-[0-9a-f]{8}$/)
    assert.equal(m('scope', '--mode', 'module', '--path', 'src/**').json.known.length, 2, 'the next scan is told what is known')
    // The evaluator reuses one id; the same cause comes back under a new id too, and counts once.
    const second = (() => {
      const file = path.join(scratch, 'second.json')
      fs.writeFileSync(file, JSON.stringify(doc([finding(a, 'src/orders.js', { evidence: 'still there', rootCause: 'orders duplicates its rule' }), finding('Q9', 'src/orders.js')])))
      return m('ingest', '--file', file)
    })()
    assert.deepEqual(second.json.added, [])
    assert.deepEqual(second.json.confirmed, [a])
    assert.deepEqual(second.json.closed, [b])
    assert.equal(item(a).recurrences, 2)
    assert.equal(item(a).evidence, 'still there')
    assert.equal(item(a).rootCause, 'src/orders.js repeats a rule', 'new wording for a known id keeps the item')
    assert.equal(item(b).status, 'resolved')
    assert.equal(m('ingest', '--file', path.join(scratch, 'second.json')).status, 2, 'a scan is ingested once')
    // A scan of other files leaves this item alone.
    scan(doc([]), '--mode', 'module', '--path', 'src/legacy.js')
    assert.equal(item(a).status, 'open')
  })

  scenario('healthy code: a scan with no findings leaves nothing to do', () => {
    fs.rmSync(INV, { force: true })
    assert.equal(scan(doc([]), '--mode', 'full').json.added.length, 0)
    const r = m('next')
    assert.equal(r.status, 0)
    assert.equal(r.json.action, 'none')
  })

  scenario('next: often-changed debt first; high risk becomes a proposal; active feature work is left alone', () => {
    fs.rmSync(INV, { force: true })
    scan(doc([
      finding('Q1', 'src/legacy.js', { rootCause: 'legacy repeats a rule' }),
      finding('Q2', 'src/orders.js', { rootCause: 'orders repeats a rule' }),
      finding('Q3', 'src/pricing.js', { rootCause: 'pricing repeats a rule' }),
    ], [finding('Q4', 'src/util.js', { rootCause: 'util changes a public call', category: 'Interfaces', autonomous: false, decision: 'rename the export' })]),
    '--mode', 'module', '--path', 'src/**')
    git(repo, 'checkout', '-q', 'feature/discount')
    const onFeature = m('next')
    assert.equal(onFeature.status, 2)
    assert.match(onFeature.stderr, /feature\/discount is not the target or a maintenance branch/)
    git(repo, 'checkout', '-q', 'maintenance/work')
    write(repo, { 'notes.txt': 'draft' })
    assert.match(m('next').stderr, /uncommitted changes/)
    fs.rmSync(path.join(repo, 'notes.txt'))
    assert.equal(item(idFor('orders repeats a rule')).status, 'open', 'a refused start takes nothing')
    const r = m('next')
    assert.equal(r.status, 0)
    assert.equal(r.json.action, 'fix')
    const task = r.json.task
    assert.equal(task.id, idFor('orders repeats a rule'), 'the busy module outranks equal debt in a quiet one')
    assert.equal(r.json.why.commits, 4)
    assert.deepEqual(task.scope, ['src/orders.js'])
    assert.equal(task.base, git(repo, 'rev-parse', 'main'))
    assert.match(task.brief, /change no behavior/)
    assert.match(task.preserve, /authorization/)
    assert.match(task.focus, /orders repeats a rule/)
    assert.deepEqual(r.json.proposals, [idFor('util changes a public call')])
    assert.equal(item(idFor('util changes a public call')).status, 'proposed')
    const pricing = r.json.skipped.find((s) => s.id === idFor('pricing repeats a rule'))
    assert.match(pricing.reason, /feature\/discount changes src\/pricing.js/)
    assert.ok(!r.json.skipped.some((s) => s.id === idFor('legacy repeats a rule')), 'a branch idle for months is not active work')
    assert.equal(r.json.deliver, 'branch')
    assert.equal(item(task.id).status, 'in-progress')
    const again = m('next')
    assert.equal(again.status, 1, 'one run at a time')
    assert.equal(again.json.action, 'pause')
    assert.match(again.json.reasons[0], /already in progress/)
  })

  scenario('ready: a change inside its limits; a bigger one, one outside its scope, and a base that moved are not', () => {
    const id = idFor('orders repeats a rule')
    write(repo, { 'src/orders.js': 'export const list = (q) => Math.min(q.limit, 100)\n', 'tests/orders.test.js': "import { list } from '../src/orders.js'\n// kept\n" })
    const ok = m('ready', '--id', id)
    assert.equal(ok.status, 0, JSON.stringify(ok.json))
    assert.equal(ok.json.files, 2, 'a test for the scope is allowed')
    write(repo, { 'src/util.js': 'export const unused = () => 3\n' })
    const outside = m('ready', '--id', id).json.problems.find((p) => p.kind === 'out-of-scope')
    assert.match(outside.detail, /outside the task: src\/util.js/)
    git(repo, 'checkout', '-q', '--', 'src/util.js')
    write(repo, { 'src/orders.js': Array.from({ length: 50 }, (_, i) => `export const a${i} = ${i}`).join('\n') + '\n' })
    const big = m('ready', '--id', id)
    assert.equal(big.status, 1)
    assert.match(big.json.problems.map((p) => p.detail).join(' '), /lines changed \(limit 40\)/)
    write(repo, { 'src/orders.js': 'export const list = (q) => Math.min(q.limit, 100)\n' })
    // The target moves under other files: still ready. It moves under this file: rebase and test again.
    write(mainWt, { 'README.md': '# Orders service\n' })
    commitAt(mainWt, '2026-05-31T10:00:00Z', 'docs', 'README.md')
    assert.equal(m('ready', '--id', id).status, 0)
    write(mainWt, { 'src/orders.js': 'export const list = (q) => q.limit ?? 20\n' })
    commitAt(mainWt, '2026-05-31T11:00:00Z', 'default limit', 'src/orders.js')
    const stale = m('ready', '--id', id)
    assert.equal(stale.status, 1)
    assert.equal(stale.json.problems[0].kind, 'stale')
    assert.match(stale.json.problems[0].detail, /rebase/)
    git(repo, 'checkout', '-q', '--', '.')
    assert.equal(m('ready', '--id', id).json.problems.some((p) => p.kind === 'empty'), true, 'no change is not a delivery')
    git(repo, 'rebase', '-q', 'main')
    const rebased = m('ready', '--id', id).json
    assert.equal(rebased.base, git(repo, 'rev-parse', 'main'))
    assert.ok(!rebased.problems.some((p) => p.kind === 'stale'), 'a branch rebased onto the latest target is current')
    assert.equal(m('ready', '--id', idFor('legacy repeats a rule')).status, 2, 'only a task in progress is checked')
  })

  scenario('settle: an accepted fix, a failed fix put back twice, a failing baseline, and a cause already gone', () => {
    const orders = idFor('orders repeats a rule')
    const accepted = m('settle', '--id', orders, '--run-dir', changes('run-ok',
      { ...doc([], [], { batches: [{ status: 'accepted', resolved: ['Q1'] }] }), outputTokens: 5000 }))
    assert.equal(accepted.status, 0)
    assert.deepEqual([accepted.json.outcome, item(orders).status], ['fixed', 'fixed'])
    assert.equal(m('record', '--id', orders, '--outcome', 'merged', '--reason', 'early').status, 0, 'a fix can be merged straight from the branch')
    assert.equal(item(orders).status, 'resolved')
    assert.equal(m('settle', '--id', orders, '--run-dir', changes('run-ok', doc([]))).status, 2, 'only a task in progress settles')

    const legacy = idFor('legacy repeats a rule')
    const failed = changes('run-failed', doc([finding('Q1', 'src/legacy.js')], [], { batches: [{ status: 'reverted', resolved: [] }] }))
    assert.equal(m('next').json.task.id, legacy)
    const once = m('settle', '--id', legacy, '--run-dir', failed)
    assert.equal(once.status, 1)
    assert.deepEqual([once.json.outcome, item(legacy).status, item(legacy).attempts], ['failed', 'open', 1])
    assert.equal(m('next').json.task.id, legacy)
    m('settle', '--id', legacy, '--run-dir', failed)
    assert.equal(item(legacy).status, 'escalated', 'two failed attempts stop for a person')
    assert.match(item(legacy).history.at(-1).reason, /two attempts/)

    scan(doc([finding('Q1', 'src/util.js', { rootCause: 'util swallows an error', category: 'Errors' })]), '--mode', 'module', '--path', 'src/util.js')
    const util = idFor('util swallows an error')
    assert.equal(m('next').json.task.id, util)
    const blocked = m('settle', '--id', util, '--run-dir', changes('run-blocked', { ...doc([]), verifyPassed: false }))
    assert.deepEqual([blocked.json.outcome, item(util).status, item(util).attempts], ['blocked', 'open', 0], 'a broken baseline is not the fix failing')
    assert.equal(m('next').json.task.id, util)
    const gone = m('settle', '--id', util, '--run-dir', changes('run-gone', doc([])))
    assert.equal(gone.status, 0)
    assert.deepEqual([gone.json.outcome, item(util).status], ['not-found', 'resolved'], 'revalidation closes what is already gone')
    m('next')
    const unsafe = changes('run-unsafe', doc([], [], { batches: [{ status: 'revert-failed', resolved: [] }] }))
    assert.equal(M.settle(debt('x', { status: 'in-progress', attempts: 1 }), JSON.parse(fs.readFileSync(path.join(unsafe, 'changes.json'))), NOW_MS).status, 'escalated')
    assert.equal(M.settle(debt('y', { status: 'in-progress', attempts: 1 }), doc([], [finding('Q1', 'src/y.js', { autonomous: false })], { batches: [{ status: 'accepted', resolved: ['Q2'] }] }), NOW_MS).outcome, 'failed', 'a fix that needs a person is not done')
  })

  scenario('oscillation: debt that would rework a merged maintenance change stops for a person', () => {
    const r = scan(doc([finding('Q1', 'src/orders.js', { rootCause: 'orders inlines the shared rule again' })]), '--mode', 'module', '--path', 'src/orders.js')
    const id = r.json.added[0]
    assert.equal(item(id).status, 'escalated')
    assert.match(item(id).history.at(-1).reason, /oscillation: would rework D-/)
    const other = scan(doc([finding('Q1', 'src/orders.js', { rootCause: 'orders hides a failure', category: 'Errors' })]), '--mode', 'module', '--path', 'src/orders.js')
    assert.equal(item(other.json.added[0]).status, 'open', 'a different kind of debt in the same file is not oscillation')
  })

  scenario('backpressure: a full review queue, the weekly limit, a freeze and a token budget each pause the run', () => {
    const waiting = nextOf([debt('a', { status: 'delivered' }), debt('b', { status: 'fixed' }), debt('c')])
    assert.equal(waiting.action, 'pause')
    assert.match(waiting.reasons.join(' '), /2 maintenance change\(s\) wait for review \(limit 2\)/)
    assert.equal(waiting.waiting, 1)
    const items = [debt('c')]
    assert.equal(items[0].status, 'open', 'a paused run takes nothing')
    const week = nextOf([debt('d', { status: 'resolved', history: [1, 2, 3].map((n) => ({ at: ago(n), event: 'delivered' })) }), debt('e')])
    assert.match(week.reasons.join(' '), /3 delivered in the last 7 days/)
    const lastMonth = nextOf([debt('d', { status: 'resolved', history: [10, 11, 12].map((n) => ({ at: ago(n), event: 'delivered' })) }), debt('e')])
    assert.equal(lastMonth.action, 'fix')
    const freeze = nextOf([debt('f')], { freezes: [{ from: '2026-05-25', to: '2026-06-05', reason: 'release' }] })
    assert.match(freeze.reasons.join(' '), /freeze 2026-05-25 to 2026-06-05: release/)
    assert.equal(nextOf([debt('f')], { freezes: [{ from: '2026-06-02', to: '2026-06-05' }] }).action, 'fix')
    const cost = nextOf([debt('g', { status: 'resolved', history: [{ at: ago(1), event: 'fixed', tokens: 900 }] }), debt('h')], { limits: { tokensPerWeek: 800 } })
    assert.match(cost.reasons.join(' '), /900 tokens/)
    assert.equal(nextOf([debt('h')], { limits: { tokensPerWeek: 0 } }).action, 'fix', 'no token budget unless one is set')
    const big = nextOf([debt('i', { files: ['a.js', 'b.js', 'c.js'] })], { limits: { files: 2 } })
    assert.equal(big.action, 'none')
    assert.match(big.skipped[0].reason, /3 files is above the limit of 2/)
    const held = nextOf([debt('j', { status: 'delivered', files: ['src/k.js'] }), debt('k')], { limits: { openTasks: 5 } })
    assert.match(held.skipped[0].reason, /another maintenance change holds these files/)
    assert.equal(nextOf([debt('a'), debt('z')], {}, { churn: new Map([['src/z.js', 6]]) }).task.id, 'z', 'often-changed debt goes first')
    assert.equal(nextOf([debt('a'), debt('z')]).task.id, 'a')
    const moderate = nextOf([debt('l', { risk: 'moderate' })], { allowRisk: 'moderate' })
    assert.equal(moderate.action, 'fix', 'a repository may allow moderate risk')
    assert.deepEqual(nextOf([debt('l', { risk: 'moderate' })]).proposals, ['l'])
  })

  scenario('people: two rejections stop that kind of change; a stale run gives its task back; events keep their order', () => {
    const rejected = (id) => debt(id, { category: 'Naming', status: 'declined', history: [{ at: ago(5), event: 'rejected', reason: 'house style' }] })
    const r = nextOf([rejected('n1'), rejected('n2'), debt('n3', { category: 'naming' }), debt('s1')])
    assert.equal(r.task.id, 's1')
    assert.match(r.skipped[0].reason, /rejected twice: settle the standard first/)
    const stuck = debt('t', { status: 'in-progress', task: { base: 'r', target: 'main', startedAt: ago(2), files: ['src/t.js'] } })
    const back = nextOf([stuck])
    assert.equal(back.task.id, 't')
    assert.ok(stuck.history.some((h) => h.event === 'abandoned'))
    const delivered = debt('u', { status: 'fixed' })
    assert.throws(() => M.recordOutcome(delivered, 'rejected', { now: NOW_MS }), /needs --reason/)
    assert.throws(() => M.recordOutcome(delivered, 'reverted', { reason: 'x', now: NOW_MS }), /cannot record reverted/)
    assert.throws(() => M.recordOutcome(delivered, 'shipped', { now: NOW_MS }), /--outcome must be one of/)
    assert.throws(() => M.recordOutcome(debt('w', { status: 'fixed' }), 'dropped', { now: NOW_MS }), /needs --reason/)
    const dropped = debt('w', { status: 'fixed', task: { base: 'r' } })
    M.recordOutcome(dropped, 'dropped', { reason: 'the rebase conflicted', now: NOW_MS })
    assert.deepEqual([dropped.status, dropped.task], ['open', undefined])
    M.recordOutcome(delivered, 'delivered', { pr: 'https://example.com/pull/7', now: NOW_MS })
    assert.equal(delivered.status, 'delivered')
    M.recordOutcome(delivered, 'merged', { now: NOW_MS })
    M.recordOutcome(delivered, 'reverted', { reason: 'broke an export', now: NOW_MS })
    assert.equal(delivered.status, 'escalated', 'a reverted maintenance change is never redone on its own')
    const proposal = debt('v', { status: 'proposed' })
    M.recordOutcome(proposal, 'rejected', { reason: 'not worth a project', now: NOW_MS })
    assert.equal(proposal.status, 'declined')
    assert.deepEqual(M.riskOf({ autonomous: false, risk: 'low', category: 'Simplicity' }), 'high')
    assert.deepEqual(M.riskOf({ autonomous: true, risk: 'low', category: 'Tests' }), 'moderate')
    assert.deepEqual(M.riskOf({ autonomous: true, risk: 'low', category: 'Simplicity' }), 'low')
  })

  scenario('describe: a maintenance pull request a reviewer can read without the diff', () => {
    const id = idFor('orders repeats a rule')
    const inv = inventory()
    inv.items.find((i) => i.id === id).evidence = 'src/orders.js:1 skips cursor-paging; a follow-up is planned'
    fs.writeFileSync(INV, JSON.stringify(inv))
    const dir = changes('run-describe', { results: [{ name: 'unit tests', passed: true }], quality: { batches: [{ status: 'accepted', resolved: ['Q1'] }] } })
    write(dir, { 'structure/structure.md': '1 unit, low risk\n' })
    const out = path.join(scratch, 'body.md')
    const r = m('describe', '--id', id, '--run-dir', dir, '--out', out)
    assert.equal(r.status, 0)
    assert.equal(r.json.title, 'maintenance: orders repeats a rule')
    const body = fs.readFileSync(out, 'utf8')
    for (const h of ['## Debt', '## Why now', '## Change', '## Scope', '## Behavior kept', '## Verification', '## Risk', '## Structural changes']) assert.ok(body.includes(h), h)
    assert.match(body, /\*\*Maintenance change\*\* — no new behavior/)
    assert.match(body, /- unit tests: passed/)
    assert.match(body, /checked by a reviewer who did not write it/)
    assert.match(body, /## Patterns\n- `cursor-paging`/)
    assert.ok(!body.includes('`follow-up`'), 'only real pattern ids are cited')
  })

  scenario('health: new, resolved and outstanding debt, hotspots, deprecated use and review outcomes — never one score', () => {
    const out = path.join(scratch, 'health.md')
    const r = m('health', '--out', out)
    assert.equal(r.status, 0)
    const h = r.json
    assert.ok(h.debt.new >= 5)
    assert.ok(h.debt.resolved >= 2)
    assert.ok(h.debt.outstanding >= 3)
    assert.equal(h.hotspots[0].file, 'src/orders.js')
    assert.deepEqual(h.deprecated, [{ pattern: 'offset-paging', replacedBy: 'cursor-paging', files: 1 }])
    assert.deepEqual(h.debt.proposed, [], 'a later scan of its file that did not find the proposal again closed it')
    assert.deepEqual(h.review.waiting, [], 'nothing waits for review: the merged fix left the queue')
    assert.ok(h.debt.escalated.some((e) => /oscillation/.test(e.reason)))
    assert.equal(h.review.merged, 1)
    assert.ok(h.regressions >= 2)
    assert.equal(h.tokens, 5000)
    assert.ok(h.recurring.some((x) => x.category === 'Simplicity'))
    assert.match(h.prevent[0], /propose an approved pattern .* or an architecture rule .* a person approves/)
    assert.ok(!JSON.stringify(h).includes('"score"'), 'no single quality score')
    const md = fs.readFileSync(out, 'utf8')
    for (const s of ['## Hotspots', '## Deprecated patterns still in use', '## Stopped', '## Prevent it']) assert.ok(md.includes(s), s)
    assert.equal(run(repo, 'shipit').status, 2)
    assert.equal(run(repo, 'next', '--bogus', 'x').status, 2)
  })

  console.log(`\n${scenarios.length}/${scenarios.length} scenarios passed`)
} catch (e) {
  console.error(`\n✗ scenario ${scenarios.length + 1} failed: ${e.message}`)
  process.exitCode = 1
} finally {
  fs.rmSync(scratch, { recursive: true, force: true })
}
