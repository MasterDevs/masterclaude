#!/usr/bin/env node
// Repository maintenance: find accumulated debt, keep it in one inventory, and hand out one small, safe task
// at a time — never more than the people who review it can take. It runs on its own schedule, apart from
// feature work. The finding, fixing and checking are the quality pass (references/quality.md) the feature
// loop already has; this file decides what to look at, what to work on next, and what came of it.
//
//   node maintenance.mjs scope    --mode full|recent|module|hotspot|recurring|deprecated [--path <glob>] [--days <n>]
//   node maintenance.mjs ingest   --file <changes.json>
//   node maintenance.mjs next
//   node maintenance.mjs settle   --id <id> --run-dir <dir>
//   node maintenance.mjs ready    --id <id>
//   node maintenance.mjs record   --id <id> --outcome delivered|merged|rejected|dropped|reverted [--reason <text>] [--pr <url>]
//   node maintenance.mjs describe --id <id> [--run-dir <dir>] [--out <file>]
//   node maintenance.mjs health   [--days <n>] [--out <file>]
//   Every command also takes [--repo <dir>] [--target <ref>] [--inventory <file>] [--now <ISO date>].
//
// `scope` picks the files a scan reads and prints the brief for an evaluate-only quality pass over them.
// `ingest` merges that pass's findings into the inventory: a cause found again keeps its id, and an item in
// the scanned files that was not found again is closed. `next` applies the repository's limits and returns
// one task, a pause with its reasons, or nothing when the code is healthy. `settle` reads the fix run's
// result; `ready` checks the work against the latest target before delivery; `record` keeps what people did
// with it. The repository sets its limits in .masterdevs/maintenance.json; the inventory lives in the git
// directory, shared by every worktree and never part of a change.
//
// Exit codes: 0 done (next: a task, or nothing to do), 1 paused, not ready, or not settled, 2 usage error.

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { UsageError, git, zsplit, globMatch, loadConfig, treeFingerprint, validate } from './harness.mjs'
import { loadPatterns } from './patterns.mjs'

export const CONFIG_REL = path.join('.masterdevs', 'maintenance.json')
export const MODES = ['full', 'recent', 'module', 'hotspot', 'recurring', 'deprecated']
export const ITEM_STATUSES = ['open', 'in-progress', 'fixed', 'delivered', 'resolved', 'proposed', 'declined', 'escalated']
const OUTSTANDING = new Set(['open', 'in-progress', 'fixed', 'delivered', 'proposed', 'escalated'])
const RISKS = ['low', 'moderate', 'high']
const SEVERITY = { critical: 8, high: 5, medium: 3, low: 1 }
const CONFIDENCE = { high: 1, medium: 0.7, low: 0.4 }
const EFFORT = { small: 1, medium: 2, large: 4 }
const RISK_COST = { low: 1, moderate: 2, high: 4 }
// Consolidation, responsibilities, utilities and test organization: worth doing, but a reviewer must read it.
const MODERATE_CATEGORIES = new Set(['architecture', 'abstraction', 'patterns', 'tests', 'data'])
const DAY = 86400000
const STALE_TASK_DAYS = 1
const OSCILLATION_DAYS = 60

const arr = (v) => (Array.isArray(v) ? v : [])
const txt = (v) => (typeof v === 'string' ? v : v == null ? '' : String(v))
const norm = (s) => txt(s).toLowerCase().replace(/\s+/g, ' ').trim()
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const daysAgo = (now, iso) => (now - Date.parse(iso)) / DAY

// ── Configuration ───────────────────────────────────────────────────────────

export const DEFAULTS = {
  version: 1,
  allowRisk: 'low',                 // the highest risk fixed without a person; high risk is always a proposal
  limits: { openTasks: 2, tasksPerWeek: 3, files: 5, lines: 200, scanFiles: 40, concurrent: 1, tokensPerWeek: 0 },
  hotspotDays: 90,                  // the window change frequency is counted over
  activeDays: 14,                   // a branch with a commit this recent is active feature work
  exclude: [],
  tests: ['**/test/**', '**/tests/**', '**/__tests__/**', '**/*.test.*', '**/*.spec.*', '**/test_*.py', '**/*_test.*'],
  freezes: [],                      // [{from, to, reason}], dates inclusive
  deliver: 'branch',                // branch: commit on a maintenance branch · pull-request: also open one
}

export function validateConfig(raw) {
  const bad = (msg) => { throw new UsageError(`${CONFIG_REL}: ${msg}`) }
  if (!isObj(raw)) bad('must be a JSON object')
  for (const k of Object.keys(raw)) if (!(k in DEFAULTS)) bad(`unknown key "${k}" (expected ${Object.keys(DEFAULTS).join(', ')})`)
  const c = { ...DEFAULTS, ...raw, limits: { ...DEFAULTS.limits, ...(raw.limits || {}) } }
  if (c.version !== 1) bad('"version" must be 1')
  if (!['low', 'moderate'].includes(c.allowRisk)) bad('"allowRisk" must be low or moderate: high risk is always a proposal')
  if (!isObj(raw.limits ?? {})) bad('"limits" must be an object')
  for (const [k, v] of Object.entries(c.limits)) {
    if (!(k in DEFAULTS.limits)) bad(`limits has unknown key "${k}"`)
    if (!Number.isInteger(v) || v < 0) bad(`limits.${k} must be a whole number`)
  }
  for (const k of ['hotspotDays', 'activeDays']) if (!Number.isInteger(c[k]) || c[k] < 1) bad(`"${k}" must be a whole number of days`)
  for (const k of ['exclude', 'tests']) if (!Array.isArray(c[k]) || c[k].some((g) => typeof g !== 'string')) bad(`"${k}" must be an array of globs`)
  if (!Array.isArray(c.freezes) || c.freezes.some((f) => !isObj(f) || !/^\d{4}-\d\d-\d\d$/.test(f.from) || !/^\d{4}-\d\d-\d\d$/.test(f.to))) {
    bad('"freezes" must be [{from: "YYYY-MM-DD", to: "YYYY-MM-DD", reason}]')
  }
  if (!['branch', 'pull-request'].includes(c.deliver)) bad('"deliver" must be branch or pull-request')
  return c
}

export function loadMaintenanceConfig(repo) {
  const file = path.join(repo, CONFIG_REL)
  if (!fs.existsSync(file)) return validateConfig({})
  try { return validateConfig(JSON.parse(fs.readFileSync(file, 'utf8'))) } catch (e) {
    if (e instanceof UsageError) throw e
    throw new UsageError(`${CONFIG_REL} is not valid JSON: ${e.message}`)
  }
}

// ── Inventory ───────────────────────────────────────────────────────────────

export function inventoryPath(repo) {
  const r = git(repo, ['rev-parse', '--git-common-dir'])
  if (!r.ok) throw new UsageError('maintenance needs a git repository')
  return path.join(path.resolve(repo, r.out.trim()), 'masterdevs', 'maintenance.json')
}

export function loadInventory(file) {
  if (!fs.existsSync(file)) return { schema: 'maintenance-inventory/1', items: [], scans: [] }
  try {
    const inv = JSON.parse(fs.readFileSync(file, 'utf8'))
    return { schema: 'maintenance-inventory/1', items: arr(inv.items), scans: arr(inv.scans) }
  } catch (e) { throw new UsageError(`cannot read the inventory ${file}: ${e.message}`) }
}

export function saveInventory(file, inv) {
  for (const item of inv.items) {
    const problems = validate('debt', item, item.id)
    if (problems.length) throw new UsageError(`not saved: ${problems.join('; ')}`)
  }
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(inv, null, 2) + '\n')
}

const event = (item, at, kind, extra = {}) => { item.history.push({ at, event: kind, ...extra }) }

// ── Git facts ───────────────────────────────────────────────────────────────

const headOf = (repo, ref) => { const r = git(repo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]); return r.ok ? r.out.trim() : null }

export function resolveTarget(repo, explicit) {
  for (const ref of explicit ? [explicit] : ['origin/HEAD', 'origin/main', 'origin/master', 'main', 'master', 'HEAD']) {
    const rev = headOf(repo, ref)
    if (rev) return { ref, rev }
  }
  throw new UsageError(explicit ? `--target ${explicit} is not a commit` : 'no target branch found; pass --target')
}

const tracked = (repo, rev) => zsplit(git(repo, ['ls-tree', '-r', '--name-only', '-z', rev]).out)

// Commits per file in the window: how often people change it, the strongest sign that debt there costs.
export function churnOf(repo, rev, days, now) {
  const since = new Date(now - days * DAY).toISOString()
  const r = git(repo, ['log', rev, `--since=${since}`, '--name-only', '--format=%x00'])
  const counts = new Map()
  for (const block of r.out.split('\0')) {
    for (const f of new Set(block.split('\n').map((l) => l.trim()).filter(Boolean))) counts.set(f, (counts.get(f) || 0) + 1)
  }
  return counts
}

// Branches with recent commits, other than the target and maintenance branches, and the files each changed.
export function activeBranches(repo, target, days, now) {
  const r = git(repo, ['for-each-ref', '--format=%(refname:short)%09%(committerdate:unix)', 'refs/heads', 'refs/remotes'])
  const out = []
  for (const line of r.out.split('\n').filter(Boolean)) {
    const [name, unix] = line.split('\t')
    if (name === target.ref || /(^|\/)HEAD$/.test(name) || /(^|\/)maintenance\//.test(name)) continue
    if ((now - Number(unix) * 1000) / DAY > days) continue
    const tip = headOf(repo, name)
    if (!tip || tip === target.rev) continue
    const mb = git(repo, ['merge-base', target.rev, tip])
    if (!mb.ok) continue
    const files = zsplit(git(repo, ['diff', '--name-only', '-z', mb.out.trim(), tip]).out)
    if (files.length) out.push({ branch: name, files })
  }
  return out
}

const filesIn = (text, known) => [...new Set([...txt(text).matchAll(/([\w@.\-/]+\.[\w]+)(?::\d+)?/g)].map((m) => m[1].replace(/^\.\//, '')))]
  .filter((f) => known.has(f))

// ── Classification ──────────────────────────────────────────────────────────

// The risk of doing the work, from what the fix would touch. A fix that is not autonomous (an interface,
// stored data, business rules, authorization, workflow behavior: see quality.md) is a project for a person.
export function riskOf(f) {
  if (f.autonomous === false || f.risk === 'high') return 'high'
  if (f.risk === 'medium' || MODERATE_CATEGORIES.has(norm(f.category))) return 'moderate'
  return 'low'
}

// Higher is sooner: severe, certain, often-changed, recurring debt that is cheap and safe to fix. The parts
// are returned with the score, so the order can be explained; the score is never reported as quality.
export function priorityOf(item, churn) {
  const commits = item.files.reduce((n, f) => n + (churn.get(f) || 0), 0)
  const value = (SEVERITY[item.severity] || 1) * (CONFIDENCE[item.confidence] || 0.4) * (1 + Math.log2(1 + commits))
    * (1 + 0.5 * Math.max(0, item.recurrences - 1))
  const cost = (EFFORT[item.effort] || EFFORT.medium) * RISK_COST[item.risk]
  return { score: Math.round((value / cost) * 100) / 100, commits, severity: item.severity, confidence: item.confidence,
    recurrences: item.recurrences, effort: item.effort, risk: item.risk }
}

const idOf = (f, files) => 'D-' + crypto.createHash('sha1')
  .update([norm(f.category), norm(f.rootCause), [...files].sort().join(',')].join('|')).digest('hex').slice(0, 8)

// ── Scope of a scan ─────────────────────────────────────────────────────────

const SCAN_BRIEF = 'A maintenance scan, not a feature. Report the accumulated debt in the files below as they stand, ' +
  'only where there is evidence that it costs something now: naming or control flow that hides meaning, needless ' +
  'abstraction, duplicated domain logic or validation, coupling or a boundary that points the wrong way, obsolete ' +
  'compatibility code, flags, dependencies or dead code, stale documentation, wasteful queries, serialization or ' +
  'calculations, brittle tests or mocks, and risky code no test covers. Healthy code is a valid result: do not ' +
  'report preferences, and do not count lines. Give each finding an `effort` (small, medium, large).'

export function scanScope(repo, opts, cfg, inv, target, now) {
  const all = tracked(repo, target.rev).filter((f) => !f.startsWith('.masterdevs/') && !cfg.exclude.some((g) => globMatch(g, f)))
  const churn = churnOf(repo, target.rev, cfg.hotspotDays, now)
  let files
  switch (opts.mode) {
    case 'full': files = all; break
    case 'hotspot': files = all.filter((f) => churn.has(f)); break
    case 'recent': {
      const recent = churnOf(repo, target.rev, Number(opts.days) || cfg.activeDays, now)
      files = all.filter((f) => recent.has(f)); break
    }
    case 'module':
      if (!opts.path) throw new UsageError('--mode module needs --path <glob>')
      files = all.filter((f) => globMatch(opts.path, f)); break
    case 'recurring': {
      const again = new Set(inv.items.filter((i) => OUTSTANDING.has(i.status) && i.recurrences > 1).flatMap((i) => i.files))
      files = all.filter((f) => again.has(f)); break
    }
    case 'deprecated': {
      const old = loadPatterns(repo).patterns.filter((p) => p.status === 'deprecated')
      files = all.filter((f) => old.some((p) => arr(p.scope).some((g) => globMatch(g, f)))); break
    }
    default: throw new UsageError(`--mode must be one of ${MODES.join(', ')}`)
  }
  // Most-changed first, so a capped scan reads the files that cost the most; what is left out is said.
  files = [...files].sort((a, b) => (churn.get(b) || 0) - (churn.get(a) || 0) || a.localeCompare(b))
  const dropped = files.slice(cfg.limits.scanFiles)
  files = files.slice(0, cfg.limits.scanFiles)
  const inScope = new Set(files)
  const known = inv.items.filter((i) => OUTSTANDING.has(i.status) && i.files.some((f) => inScope.has(f)))
    .map((i) => ({ id: i.id, rootCause: i.rootCause, location: i.location }))
  const brief = `${SCAN_BRIEF}\n\nFiles: ${files.join(', ')}` + (known.length
    ? `\n\nKnown debt in these files. When you find the same cause, use its id as the finding id:\n${known.map((k) => `- ${k.id}: ${k.rootCause} (${k.location})`).join('\n')}`
    : '')
  return { mode: opts.mode, revision: target.rev, files, dropped: dropped.length, droppedFiles: dropped, known, brief }
}

// ── Ingest a scan ───────────────────────────────────────────────────────────

const findingsOf = (doc) => {
  const q = doc.quality || doc
  return [...arr(q.open), ...arr(q.escalated)].filter((f) => f.severity !== 'informational')
}

export function ingest(inv, doc, scan, known, now, repoFiles) {
  const at = new Date(now).toISOString()
  const byId = new Map(inv.items.map((i) => [i.id, i]))
  const seen = new Set()
  const added = []
  const confirmed = []
  for (const f of findingsOf(doc)) {
    let files = filesIn(f.location, repoFiles)
    const prior = byId.get(f.id)
    if (!files.length && prior) files = prior.files
    if (!files.length) continue
    const id = prior ? prior.id : idOf(f, files)
    if (seen.has(id)) continue
    seen.add(id)
    const fields = { category: txt(f.category) || 'other', rootCause: txt(f.rootCause), files, location: txt(f.location),
      evidence: txt(f.evidence), remediation: txt(f.remediation), severity: f.severity, confidence: f.confidence,
      effort: EFFORT[f.effort] ? f.effort : 'medium', fixRisk: f.risk, autonomous: f.autonomous !== false,
      decision: txt(f.decision), risk: riskOf(f) }
    const item = byId.get(id)
    if (item) {
      // Found again: new evidence, same id. Declined and escalated debt stays where people put it.
      Object.assign(item, { ...fields, category: item.category, rootCause: item.rootCause })
      item.recurrences += 1
      item.lastSeen = { at, revision: scan.revision }
      if (item.status === 'resolved') { item.status = 'open'; event(item, at, 'reopened', { revision: scan.revision }) }
      confirmed.push(id)
      continue
    }
    const fresh = { schema: 'debt/1', id, ...fields, status: 'open', recurrences: 1, attempts: 0,
      firstSeen: { at, revision: scan.revision }, lastSeen: { at, revision: scan.revision }, history: [] }
    event(fresh, at, 'found', { revision: scan.revision })
    // Undoing or redoing what a maintenance change just did, in the same files and kind of debt: the
    // standards disagree, and a person settles which one holds.
    const undone = inv.items.find((i) => i.status === 'resolved' && norm(i.category) === norm(fresh.category)
      && i.files.some((x) => files.includes(x)) && i.history.some((h) => h.event === 'merged' && daysAgo(now, h.at) <= OSCILLATION_DAYS))
    if (undone) {
      fresh.status = 'escalated'
      event(fresh, at, 'escalated', { reason: `oscillation: would rework ${undone.id}, merged as maintenance within ${OSCILLATION_DAYS} days` })
    }
    inv.items.push(fresh)
    byId.set(id, fresh)
    added.push(id)
  }
  // Debt in the scanned files that the scan did not find again is gone, or never was.
  const scanned = new Set(scan.files)
  const closed = []
  for (const item of inv.items) {
    if (seen.has(item.id) || !['open', 'proposed'].includes(item.status)) continue
    const gone = item.files.every((f) => !repoFiles.has(f))
    if (gone || item.files.every((f) => scanned.has(f))) {
      item.status = 'resolved'
      event(item, at, 'closed', { revision: scan.revision, reason: gone ? 'its files are gone' : 'not found by a later scan' })
      closed.push(item.id)
    }
  }
  return { added, confirmed, closed, known: known.length }
}

// ── The next task ───────────────────────────────────────────────────────────

const inFreeze = (cfg, now) => {
  const day = new Date(now).toISOString().slice(0, 10)
  return cfg.freezes.find((f) => f.from <= day && day <= f.to) || null
}
const within = (item, kind, days, now) => item.history.filter((h) => h.event === kind && daysAgo(now, h.at) <= days)

export function next(inv, cfg, { target, branches, churn, now }) {
  const at = new Date(now).toISOString()
  // A run that started and never reported back gives its task back.
  for (const i of inv.items.filter((x) => x.status === 'in-progress' && daysAgo(now, x.task.startedAt) > STALE_TASK_DAYS)) {
    i.status = 'open'
    event(i, at, 'abandoned', { reason: 'no result within a day' })
  }
  const reasons = []
  const freeze = inFreeze(cfg, now)
  if (freeze) reasons.push(`freeze ${freeze.from} to ${freeze.to}${freeze.reason ? `: ${freeze.reason}` : ''}`)
  const running = inv.items.filter((i) => i.status === 'in-progress').length
  if (running >= cfg.limits.concurrent) reasons.push(`${running} maintenance run(s) already in progress (limit ${cfg.limits.concurrent})`)
  const waiting = inv.items.filter((i) => ['fixed', 'delivered'].includes(i.status)).length
  if (waiting >= cfg.limits.openTasks) reasons.push(`${waiting} maintenance change(s) wait for review (limit ${cfg.limits.openTasks})`)
  const week = inv.items.reduce((n, i) => n + within(i, 'delivered', 7, now).length, 0)
  if (week >= cfg.limits.tasksPerWeek) reasons.push(`${week} delivered in the last 7 days (limit ${cfg.limits.tasksPerWeek})`)
  const tokens = inv.items.reduce((n, i) => n + i.history.filter((h) => daysAgo(now, h.at) <= 7).reduce((t, h) => t + (h.tokens || 0), 0), 0)
  if (cfg.limits.tokensPerWeek && tokens >= cfg.limits.tokensPerWeek) reasons.push(`${tokens} tokens spent in the last 7 days (limit ${cfg.limits.tokensPerWeek})`)

  // People said no to this kind of change twice: stop proposing it until a standard settles it.
  const declinedKinds = new Map()
  for (const i of inv.items) if (within(i, 'rejected', 90, now).length) declinedKinds.set(norm(i.category), (declinedKinds.get(norm(i.category)) || 0) + 1)
  const busy = new Set(inv.items.filter((i) => ['in-progress', 'fixed', 'delivered'].includes(i.status)).flatMap((i) => i.files))
  const skipped = []
  const proposals = []
  const candidates = []
  for (const i of inv.items.filter((x) => x.status === 'open')) {
    if (RISKS.indexOf(i.risk) > RISKS.indexOf(cfg.allowRisk)) {
      i.status = 'proposed'
      event(i, at, 'proposed', { reason: `${i.risk} risk is above the allowance (${cfg.allowRisk})` })
      proposals.push(i.id)
      continue
    }
    if ((declinedKinds.get(norm(i.category)) || 0) >= 2) { skipped.push({ id: i.id, reason: `${i.category} changes were rejected twice: settle the standard first` }); continue }
    if (i.files.length > cfg.limits.files) { skipped.push({ id: i.id, reason: `${i.files.length} files is above the limit of ${cfg.limits.files}` }); continue }
    const clash = branches.find((b) => b.files.some((f) => i.files.includes(f)))
    if (clash) { skipped.push({ id: i.id, reason: `active work on ${clash.branch} changes ${clash.files.filter((f) => i.files.includes(f)).join(', ')}` }); continue }
    if (i.files.some((f) => busy.has(f))) { skipped.push({ id: i.id, reason: 'another maintenance change holds these files' }); continue }
    candidates.push({ item: i, why: priorityOf(i, churn) })
  }
  candidates.sort((a, b) => b.why.score - a.why.score || a.item.id.localeCompare(b.item.id))
  if (reasons.length) return { action: 'pause', reasons, proposals, skipped, waiting: candidates.length }
  if (!candidates.length) return { action: 'none', proposals, skipped }
  const { item, why } = candidates[0]
  item.status = 'in-progress'
  item.attempts += 1
  item.task = { base: target.rev, target: target.ref, startedAt: at, files: item.files }
  event(item, at, 'started', { revision: target.rev })
  return { action: 'fix', task: taskOf(item, cfg), why, proposals, skipped, waiting: candidates.length - 1 }
}

const PRESERVE = 'what callers, stored data and people see: public interfaces and API contracts, money and other business ' +
  'results, data, tenant and authorization rules, workflow behavior, customer-specific variations, the user interface ' +
  'and external contracts'

export function taskOf(item, cfg) {
  return {
    id: item.id, deficiency: item.rootCause, evidence: item.evidence, improvement: item.remediation,
    preserve: PRESERVE, scope: item.files, base: item.task.base, risk: item.risk,
    prohibited: ['any file outside the scope, except tests for it', 'weakening or deleting a test', 'protected files', 'new features or speculative optimization'],
    verification: 'the test suite as a baseline first, characterization tests where nothing covers the scope, then the suite again',
    completion: 'the evaluator no longer finds the deficiency, the suite passes, and the change is inside the limits',
    limits: { files: cfg.limits.files, lines: cfg.limits.lines },
    brief: `Maintenance task ${item.id}, not a feature. Improve one thing and change no behavior.\n\n` +
      `Deficiency: ${item.rootCause}\nEvidence: ${item.evidence}\nIntended change: ${item.remediation}\n` +
      `Scope: ${item.files.join(', ')} (and tests for them)\nPreserve exactly: ${PRESERVE}.\n` +
      `Do not: edit outside the scope, weaken a test, edit a protected file, add features or optimize on speculation. ` +
      `Where no test covers the scope, add a characterization test first.`,
    focus: `${item.rootCause} (${item.location}). Evidence: ${item.evidence}`,
  }
}

// ── After the fix run ───────────────────────────────────────────────────────

export function settle(item, doc, now) {
  const at = new Date(now).toISOString()
  const q = doc.quality
  const tokens = Number(doc.outputTokens) || 0
  let outcome
  let reason = ''
  if (!q || doc.verifyPassed === false || arr(doc.environmentIssues).length) {
    outcome = 'blocked'
    reason = !q ? 'the run has no quality result' : 'the baseline suite or the environment failed, so nothing was changed'
  } else {
    const batches = arr(q.batches)
    const found = batches.length + arr(q.open).length + arr(q.escalated).length
    if (batches.some((b) => b.status === 'revert-failed')) { outcome = 'unsafe'; reason = 'a failed fix could not be put back' }
    else if (!found) { outcome = 'not-found'; reason = 'the deficiency is no longer in the code' }
    else if (batches.some((b) => b.status === 'accepted') && !arr(q.open).length && !arr(q.escalated).length) outcome = 'fixed'
    else { outcome = 'failed'; reason = arr(q.escalated).length ? 'the fix needs a person' : 'no fix was accepted, and the files were put back' }
  }
  const next = { fixed: 'fixed', 'not-found': 'resolved', blocked: 'open', failed: item.attempts >= 2 ? 'escalated' : 'open', unsafe: 'escalated' }[outcome]
  if (outcome === 'blocked') item.attempts = Math.max(0, item.attempts - 1)
  item.status = next
  if (next !== 'fixed') delete item.task
  event(item, at, outcome, { ...(reason ? { reason } : {}), ...(tokens ? { tokens } : {}) })
  if (next === 'escalated' && outcome === 'failed') event(item, at, 'escalated', { reason: 'two attempts did not produce an accepted fix' })
  return { id: item.id, outcome, status: next, reason }
}

// The work against the latest target, before anyone reviews it: a base that moved under the task's files,
// a change bigger than the limits, or a file outside the task's scope.
export function readiness(repo, item, cfg, target) {
  const problems = []
  if (!item.task) throw new UsageError(`${item.id} has no task in progress`)
  // Measured from where this branch meets the target, so a branch rebased onto the latest target is current.
  const mb = git(repo, ['merge-base', 'HEAD', target.rev])
  const base = mb.ok ? mb.out.trim() : item.task.base
  if (target.rev !== base) {
    const moved = zsplit(git(repo, ['diff', '--name-only', '-z', base, target.rev]).out).filter((f) => item.files.includes(f))
    if (moved.length) problems.push({ kind: 'stale', detail: `${target.ref} changed ${moved.join(', ')} since the task began: rebase onto it, check the finding still holds, and run the tests again` })
  }
  const tree = treeFingerprint(repo)
  if (!tree) throw new UsageError('cannot fingerprint the worktree')
  const stats = git(repo, ['diff-tree', '-r', '--numstat', '-z', `${base}^{tree}`, tree]).out
  const changes = []
  for (const rec of zsplit(stats)) {
    const [added, removed, file] = rec.split('\t')
    changes.push({ file, lines: (Number(added) || 0) + (Number(removed) || 0) })
  }
  const lines = changes.reduce((n, c) => n + c.lines, 0)
  const outside = changes.map((c) => c.file).filter((f) => !item.files.includes(f) && !cfg.tests.some((g) => globMatch(g, f)))
  if (!changes.length) problems.push({ kind: 'empty', detail: 'nothing changed' })
  if (changes.length > cfg.limits.files) problems.push({ kind: 'too-big', detail: `${changes.length} files changed (limit ${cfg.limits.files})` })
  if (lines > cfg.limits.lines) problems.push({ kind: 'too-big', detail: `${lines} lines changed (limit ${cfg.limits.lines})` })
  if (outside.length) problems.push({ kind: 'out-of-scope', detail: `outside the task: ${outside.join(', ')}` })
  return { id: item.id, ready: !problems.length, base, files: changes.length, lines, problems }
}

const OUTCOMES = {
  delivered: { from: ['fixed'], to: 'delivered' },
  merged: { from: ['delivered', 'fixed'], to: 'resolved' },
  rejected: { from: ['delivered', 'fixed', 'proposed'], to: 'declined' },
  dropped: { from: ['fixed'], to: 'open' },               // the run gave the fix up, such as a rebase that failed
  reverted: { from: ['resolved'], to: 'escalated' },
}

export function recordOutcome(item, outcome, { reason, pr, now }) {
  const rule = OUTCOMES[outcome]
  if (!rule) throw new UsageError(`--outcome must be one of ${Object.keys(OUTCOMES).join(', ')}`)
  if (!rule.from.includes(item.status)) throw new UsageError(`${item.id} is ${item.status}: cannot record ${outcome}`)
  if (['rejected', 'reverted', 'dropped'].includes(outcome) && !txt(reason).trim()) throw new UsageError(`${outcome} needs --reason`)
  item.status = rule.to
  if (rule.to !== 'delivered') delete item.task
  event(item, new Date(now).toISOString(), outcome, { ...(reason ? { reason } : {}), ...(pr ? { pr } : {}) })
  return { id: item.id, status: item.status }
}

// ── Delivery text ───────────────────────────────────────────────────────────

export function describe(item, cfg, runDir, patternIds = []) {
  const doc = runDir && fs.existsSync(path.join(runDir, 'changes.json')) ? JSON.parse(fs.readFileSync(path.join(runDir, 'changes.json'), 'utf8')) : {}
  const structure = runDir && fs.existsSync(path.join(runDir, 'structure', 'structure.md')) ? fs.readFileSync(path.join(runDir, 'structure', 'structure.md'), 'utf8') : ''
  const said = [item.evidence, item.remediation, item.decision].join(' ')
  const patterns = patternIds.filter((id) => new RegExp(`\\b${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(said))
  const batches = arr(doc.quality && doc.quality.batches).filter((b) => b.status === 'accepted')
  const results = arr(doc.results).map((r) => `- ${r.name}: ${r.passed ? 'passed' : 'failed'}`)
  const title = `maintenance: ${item.rootCause}`.slice(0, 120)
  const body = [
    `**Maintenance change** — no new behavior. Inventory item \`${item.id}\` (${item.category}).`, '',
    `## Debt`, item.rootCause, '', `## Why now`, `${item.evidence}`,
    `Found ${item.recurrences} time(s); severity ${item.severity}, confidence ${item.confidence}.`, '',
    `## Change`, item.remediation, '', `## Scope`, item.files.map((f) => `- \`${f}\``).join('\n'), '',
    `## Behavior kept`, `${PRESERVE}.`, '',
    `## Verification`, ...(results.length ? results : ['- the full test suite, before and after']),
    ...(batches.length ? [`- ${batches.length} fix batch(es), each checked by a reviewer who did not write it`] : []), '',
    `## Risk`, `${item.risk} (limit for unattended work: ${cfg.allowRisk})`,
    ...(patterns.length ? ['', '## Patterns', patterns.map((p) => `- \`${p}\``).join('\n')] : []),
    ...(structure ? ['', '## Structural changes', structure] : []),
  ].join('\n')
  return { title, body }
}

// ── Health ──────────────────────────────────────────────────────────────────

export function health(inv, cfg, { churn, deprecated, now, days }) {
  const recent = (h, kind) => h.event === kind && daysAgo(now, h.at) <= days
  const count = (kind) => inv.items.reduce((n, i) => n + i.history.filter((h) => recent(h, kind)).length, 0)
  const outstanding = inv.items.filter((i) => OUTSTANDING.has(i.status))
  const byCategory = {}
  for (const i of outstanding) byCategory[i.category] = (byCategory[i.category] || 0) + 1
  const kinds = {}
  for (const i of inv.items.filter((x) => daysAgo(now, x.firstSeen.at) <= days || x.recurrences > 1)) kinds[i.category] = (kinds[i.category] || 0) + 1
  const recurring = Object.entries(kinds).filter(([, n]) => n >= 3).map(([category, n]) => ({ category, items: n }))
  const files = new Map()
  for (const i of outstanding) for (const f of i.files) files.set(f, (files.get(f) || 0) + 1)
  const hotspots = [...files].map(([file, items]) => ({ file, items, commits: churn.get(file) || 0 }))
    .sort((a, b) => b.commits - a.commits || b.items - a.items).slice(0, 5)
  const merged = count('merged'); const rejected = count('rejected'); const reverted = count('reverted')
  const reasons = inv.items.flatMap((i) => i.history.filter((h) => (recent(h, 'rejected') || recent(h, 'reverted')) && h.reason).map((h) => `${i.id}: ${h.reason}`))
  return {
    days,
    debt: { new: inv.items.filter((i) => daysAgo(now, i.firstSeen.at) <= days).length, resolved: count('closed') + count('not-found') + merged,
      outstanding: outstanding.length, byCategory, proposed: outstanding.filter((i) => i.status === 'proposed').map((i) => i.id),
      escalated: outstanding.filter((i) => i.status === 'escalated').map((i) => ({ id: i.id, reason: (i.history.filter((h) => h.event === 'escalated').pop() || {}).reason || '' })) },
    hotspots, deprecated, recurring,
    review: { delivered: count('delivered'), merged, rejected, reverted, reasons,
      waiting: inv.items.filter((i) => ['fixed', 'delivered'].includes(i.status))
        .map((i) => ({ id: i.id, status: i.status, pr: (i.history.filter((h) => h.pr).pop() || {}).pr || '' })), limit: cfg.limits.openTasks },
    regressions: count('failed') + reverted,
    tokens: inv.items.reduce((n, i) => n + i.history.filter((h) => daysAgo(now, h.at) <= days).reduce((t, h) => t + (h.tokens || 0), 0), 0),
    prevent: recurring.map((r) => `${r.category} debt keeps appearing (${r.items} items): propose an approved pattern (.masterdevs/patterns/) or an architecture rule (.masterdevs/rules/) so review stops it — a person approves either`),
  }
}

export function healthMarkdown(h) {
  const line = (k, v) => `- **${k}:** ${v}`
  return [
    `# Maintenance health — last ${h.days} days`, '',
    line('Debt', `${h.debt.new} new, ${h.debt.resolved} resolved, ${h.debt.outstanding} outstanding`),
    line('By kind', Object.entries(h.debt.byCategory).map(([k, n]) => `${k} ${n}`).join(', ') || 'none'),
    line('Review', `${h.review.delivered} delivered, ${h.review.merged} merged, ${h.review.rejected} rejected, ${h.review.reverted} reverted; ${h.review.waiting.length} waiting (limit ${h.review.limit})`),
    line('Regressions', `${h.regressions} (failed fixes put back, and reverted changes)`),
    line('Cost', `${h.tokens} output tokens`),
    ...(h.hotspots.length ? ['', '## Hotspots', ...h.hotspots.map((s) => `- \`${s.file}\`: ${s.commits} commits, ${s.items} debt item(s)`)] : []),
    ...(h.deprecated.length ? ['', '## Deprecated patterns still in use', ...h.deprecated.map((d) => `- \`${d.pattern}\` (use \`${d.replacedBy}\`): ${d.files} file(s)`)] : []),
    ...(h.debt.proposed.length ? ['', '## Proposals for a person', ...h.debt.proposed.map((id) => `- \`${id}\``)] : []),
    ...(h.debt.escalated.length ? ['', '## Stopped', ...h.debt.escalated.map((e) => `- \`${e.id}\`: ${e.reason}`)] : []),
    ...(h.review.reasons.length ? ['', '## Why people said no', ...h.review.reasons.map((r) => `- ${r}`)] : []),
    ...(h.prevent.length ? ['', '## Prevent it', ...h.prevent.map((p) => `- ${p}`)] : []),
  ].join('\n') + '\n'
}

// ── Command line ────────────────────────────────────────────────────────────

// A task starts only in a clean checkout of the target or of a maintenance branch, so it never lands in
// someone's feature work.
export function checkout(repo, target) {
  const branch = git(repo, ['symbolic-ref', '--short', '-q', 'HEAD']).out.trim()
  const local = target.ref.replace(/^[^/]+\//, '')
  if (branch && branch !== target.ref && branch !== local && !branch.startsWith('maintenance/')) {
    throw new UsageError(`${branch} is not the target or a maintenance branch: run from a checkout of ${target.ref} that no feature work uses`)
  }
  if (git(repo, ['status', '--porcelain']).out.trim()) throw new UsageError('the checkout has uncommitted changes: maintenance starts from a clean tree')
}

function parseArgs(argv) {
  const [command, ...rest] = argv
  const opts = { command, repo: '.' }
  const valued = new Set(['--repo', '--target', '--inventory', '--now', '--mode', '--path', '--days', '--file', '--id', '--run-dir', '--outcome', '--reason', '--pr', '--out'])
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]
    if (!valued.has(a)) throw new UsageError(`unknown argument ${a}`)
    const v = rest[i + 1]
    if (v === undefined || v.startsWith('--')) throw new UsageError(`${a} needs a value`)
    opts[a.slice(2).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = v
    i++
  }
  return opts
}

const need = (opts, key, flag) => { if (!opts[key]) throw new UsageError(`${opts.command} needs ${flag}`); return opts[key] }
const itemOf = (inv, id) => { const i = inv.items.find((x) => x.id === id); if (!i) throw new UsageError(`no inventory item ${id}`); return i }
const readDoc = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch (e) { throw new UsageError(`cannot read ${file}: ${e.code === 'ENOENT' ? 'not found' : e.message}`) } }

export async function main(argv) {
  const opts = parseArgs(argv)
  const repo = path.resolve(opts.repo)
  const now = opts.now ? Date.parse(opts.now) : Date.now()
  if (Number.isNaN(now)) throw new UsageError('--now must be a date')
  const cfg = loadMaintenanceConfig(repo)
  const file = opts.inventory ? path.resolve(opts.inventory) : inventoryPath(repo)
  const inv = loadInventory(file)
  const on = () => { if (!loadConfig(repo).capabilities.maintenance) throw new UsageError('maintenance is off: set capabilities.maintenance in .masterdevs/harness.json') }
  switch (opts.command) {
    case 'scope': {
      on()
      const target = resolveTarget(repo, opts.target)
      const scan = scanScope(repo, opts, cfg, inv, target, now)
      inv.scans = [...inv.scans, { at: new Date(now).toISOString(), mode: scan.mode, revision: scan.revision, files: scan.files, known: scan.known.map((k) => k.id), ingested: false }].slice(-20)
      saveInventory(file, inv)
      const { droppedFiles, ...out } = scan
      return { code: 0, out }
    }
    case 'ingest': {
      const scan = [...inv.scans].reverse().find((s) => !s.ingested)
      if (!scan) throw new UsageError('no scan waits for its findings: run scope first')
      const result = ingest(inv, readDoc(need(opts, 'file', '--file <changes.json>')), scan, scan.known, now, new Set(tracked(repo, 'HEAD')))
      scan.ingested = true
      saveInventory(file, inv)
      return { code: 0, out: { ...result, outstanding: inv.items.filter((i) => OUTSTANDING.has(i.status)).length } }
    }
    case 'next': {
      on()
      const target = resolveTarget(repo, opts.target)
      checkout(repo, target)
      const result = next(inv, cfg, { target, branches: activeBranches(repo, target, cfg.activeDays, now), churn: churnOf(repo, target.rev, cfg.hotspotDays, now), now })
      saveInventory(file, inv)
      return { code: result.action === 'pause' ? 1 : 0, out: { ...result, deliver: cfg.deliver } }
    }
    case 'settle': {
      const item = itemOf(inv, need(opts, 'id', '--id <id>'))
      if (item.status !== 'in-progress') throw new UsageError(`${item.id} is ${item.status}, not in progress`)
      const result = settle(item, readDoc(path.join(need(opts, 'runDir', '--run-dir <dir>'), 'changes.json')), now)
      saveInventory(file, inv)
      return { code: result.outcome === 'fixed' || result.outcome === 'not-found' ? 0 : 1, out: result }
    }
    case 'ready': {
      const item = itemOf(inv, need(opts, 'id', '--id <id>'))
      const result = readiness(repo, item, cfg, resolveTarget(repo, opts.target || (item.task && item.task.target)))
      return { code: result.ready ? 0 : 1, out: result }
    }
    case 'record': {
      const item = itemOf(inv, need(opts, 'id', '--id <id>'))
      const result = recordOutcome(item, need(opts, 'outcome', '--outcome'), { reason: opts.reason, pr: opts.pr, now })
      saveInventory(file, inv)
      return { code: 0, out: result }
    }
    case 'describe': {
      const { title, body } = describe(itemOf(inv, need(opts, 'id', '--id <id>')), cfg, opts.runDir, loadPatterns(repo).patterns.map((p) => p.id))
      if (opts.out) fs.writeFileSync(opts.out, body + '\n')
      return { code: 0, out: { title, ...(opts.out ? { file: opts.out } : { body }) } }
    }
    case 'health': {
      const target = resolveTarget(repo, opts.target)
      const all = tracked(repo, target.rev)
      const deprecated = loadPatterns(repo).patterns.filter((p) => p.status === 'deprecated')
        .map((p) => ({ pattern: p.id, replacedBy: p.replacedBy || '', files: all.filter((f) => arr(p.scope).some((g) => globMatch(g, f))).length }))
        .filter((d) => d.files)
      const h = health(inv, cfg, { churn: churnOf(repo, target.rev, cfg.hotspotDays, now), deprecated, now, days: Number(opts.days) || 30 })
      if (opts.out) fs.writeFileSync(opts.out, healthMarkdown(h))
      return { code: 0, out: h }
    }
    default:
      throw new UsageError('usage: maintenance.mjs scope|ingest|next|settle|ready|record|describe|health (see the header of this file)')
  }
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href
if (invokedDirectly) {
  try {
    const { code, out } = await main(process.argv.slice(2))
    process.stdout.write(JSON.stringify(out, null, 2) + '\n')
    process.exit(code)
  } catch (e) {
    if (!(e instanceof UsageError)) throw e
    process.stderr.write(`maintenance: ${e.message}\n`)
    process.exit(2)
  }
}
