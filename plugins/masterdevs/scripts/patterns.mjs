#!/usr/bin/env node
// The repository's approved engineering patterns: one JSON file per pattern in `.masterdevs/patterns/`,
// committed with the code, so a pattern changes the way the code does — in review.
//
//   node patterns.mjs list     [--status <status>] [--repo <dir>]
//   node patterns.mjs show     <id> [--repo <dir>]                       # a readable view
//   node patterns.mjs match    [--files a,b] [--text "<the problem>"] [--limit 5] [--repo <dir>]
//   node patterns.mjs validate [--repo <dir>]                            # shape, lifecycle, references, exceptions
//   node patterns.mjs pins     --plan <plan.json> [--repo <dir>]         # pinned versions that have changed since
//   node patterns.mjs status   <id> <new status> --by <person> [--note <text>] [--replaced-by <id>] [--repo <dir>]
//   node patterns.mjs except   <id> --scope <glob> --reason <text> --alternative <text> --impact <text>
//                              --by <person> --expires <YYYY-MM-DD> [--follow-up <text>] [--repo <dir>]
//
// Only `approved` patterns carry authority. `experimental` ones apply only inside their own scope.
// How often code does something is not approval: discovery writes `proposed` files, and only a person
// moves one on, with `status`. That command is run by a person through `/masterdevs:playbook`, never by an
// agent in the feature loop. A new version is a pull request that raises `version` and adds a `proposed`
// history entry; the lifecycle starts again for that version, and the approved version stays on the main
// branch until it merges.
//
// Each constraint says how it is checked: `"check": "judgment"` for a reviewer's call, or the name of a
// deterministic check (a lint rule, an import rule, a query-count test) that a later capability runs.
//
// Exit codes: 0 fine, 1 a problem was found (validate, pins), 2 usage error. Output is JSON on stdout,
// except `show`, which prints Markdown.

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { UsageError, git, globMatch, validate, PATTERN_STATUSES } from './harness.mjs'

export const PATTERNS_REL = path.join('.masterdevs', 'patterns')
const EXCEPTIONS_FILE = 'exceptions.json'

// Who may move a pattern where. A finished state is never reopened: a new idea is a new version.
export const TRANSITIONS = {
  discovered: ['proposed', 'rejected'],
  proposed: ['approved', 'experimental', 'rejected'],
  experimental: ['approved', 'rejected', 'deprecated'],
  approved: ['deprecated', 'superseded'],
  deprecated: ['superseded'],
  rejected: [],
  superseded: [],
}
const AUTHORITATIVE = new Set(['approved', 'experimental'])

// ── Reading ─────────────────────────────────────────────────────────────────

const readJson = (file) => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch (e) {
    throw new UsageError(`${file} is not valid JSON: ${e.message}`)
  }
}

export function loadPatterns(repo) {
  const dir = path.join(repo, PATTERNS_REL)
  if (!fs.existsSync(dir)) return { patterns: [], exceptions: [] }
  const patterns = fs.readdirSync(dir).filter((f) => f.endsWith('.json') && f !== EXCEPTIONS_FILE).sort()
    .map((f) => ({ file: path.join(PATTERNS_REL, f), ...readJson(path.join(dir, f)) }))
  const exFile = path.join(dir, EXCEPTIONS_FILE)
  const exceptions = fs.existsSync(exFile) ? readJson(exFile) : []
  if (!Array.isArray(exceptions)) throw new UsageError(`${path.join(PATTERNS_REL, EXCEPTIONS_FILE)} must be an array`)
  return { patterns, exceptions }
}

// ── Matching ────────────────────────────────────────────────────────────────

const STOP = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'when', 'what', 'are', 'not', 'add', 'new'])
const words = (text) => new Set(String(text || '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !STOP.has(w)))

const inScope = (p, file) => (p.scope || []).some((g) => globMatch(g, file))
// How narrow a pattern is for these files: the longest fixed part of a scope glob that holds one of them.
const specificity = (p, files) => Math.max(0, ...(p.scope || [])
  .filter((g) => files.some((f) => globMatch(g, f))).map((g) => g.split('*')[0].length))
const expired = (ex, today) => typeof ex.expires === 'string' && ex.expires < today

// The smallest set that matters for this work: approved patterns whose scope holds a file being changed
// or whose problem shares words with the task; experimental ones only inside their scope. Each comes
// with its mandatory constraints and any exception that covers the files.
export function match({ patterns, exceptions }, { files = [], text = '', limit = 5, today }) {
  const want = words(text)
  const scored = []
  for (const p of patterns) {
    if (!AUTHORITATIVE.has(p.status)) continue
    const fileHits = files.filter((f) => inScope(p, f))
    if (p.status === 'experimental' && !fileHits.length) continue
    const about = words([p.name, p.problem, ...(p.appliesWhen || [])].join(' '))
    const textHits = [...want].filter((w) => about.has(w))
    const score = fileHits.length * 2 + textHits.length
    if (!score) continue
    scored.push({
      id: p.id, version: p.version, name: p.name, status: p.status,
      confidence: fileHits.length ? 'high' : textHits.length > 2 ? 'medium' : 'low',
      why: fileHits.length ? `scope holds ${fileHits.join(', ')}` : `shares: ${textHits.join(', ')}`,
      mandatory: (p.constraints || []).filter((c) => c.mandatory).map((c) => `${c.id}: ${c.rule}`),
      prohibited: p.prohibited || [],
      references: (p.references || []).map((r) => `${r.path}${r.symbol ? `::${r.symbol}` : ''}`),
      conflicts: p.conflicts || [],
      exceptions: exceptions.filter((e) => e.pattern === p.id && e.version === p.version && !expired(e, today)
        && files.some((f) => (e.scope || []).some((g) => globMatch(g, f)))),
      score, specificity: specificity(p, files),
    })
  }
  scored.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
  const kept = scored.slice(0, limit)
  const byId = new Map(kept.map((m) => [m.id, m]))
  // Two matched patterns that name each other as conflicting: the one whose scope is narrower for these
  // files governs. When neither is narrower, nothing decides it here — a person does.
  const conflicts = kept.flatMap((m) => m.conflicts.filter((c) => byId.has(c) && m.id < c).map((c) => {
    const [a, b] = [m, byId.get(c)]
    const governs = a.specificity === b.specificity ? null : (a.specificity > b.specificity ? a : b).id
    return { between: [a.id, b.id], governs, why: governs ? `${governs} has the narrower scope for these files` : 'equal scope: escalate' }
  }))
  // Files no approved pattern covers: a consequential decision there has no rule to lean on.
  const uncovered = files.filter((f) => !patterns.some((p) => p.status === 'approved' && inScope(p, f)))
  return { matches: kept.map(({ score, specificity: _s, ...rest }) => rest), conflicts, uncovered, dropped: scored.length - kept.length }
}

// ── Validation ──────────────────────────────────────────────────────────────

const today = () => new Date().toISOString().slice(0, 10)

export function check(repo, { patterns, exceptions }, now = today()) {
  const problems = []
  const byId = new Map()
  for (const p of patterns) {
    const at = p.file
    const { file, ...record } = p
    problems.push(...validate('pattern', record, at))
    if (byId.has(p.id)) problems.push(`${at}: id "${p.id}" is also used by ${byId.get(p.id).file}`)
    byId.set(p.id, p)
    if (path.basename(file, '.json') !== p.id) problems.push(`${at}: the file name must be the id, "${p.id}.json"`)
    ;(p.constraints || []).forEach((c, i) => {
      if (!c || typeof c.id !== 'string' || typeof c.rule !== 'string' || typeof c.mandatory !== 'boolean' || typeof c.check !== 'string') {
        problems.push(`${at}: constraints[${i}] needs id, rule, mandatory (true or false) and check ("judgment" or the check's name)`)
      }
    })
    // Every step in the history must be a move the lifecycle allows, ending at the current status. A new
    // version starts the lifecycle again.
    let state = null, version = null
    for (const h of p.history || []) {
      if (h.version !== version) { state = null; version = h.version }
      if (!PATTERN_STATUSES.includes(h.status)) problems.push(`${at}: history has unknown status ${h.status}`)
      else if (state && state !== h.status && !(TRANSITIONS[state] || []).includes(h.status)) {
        problems.push(`${at}: history moves from ${state} to ${h.status}, which the lifecycle does not allow`)
      }
      state = h.status
    }
    if (version !== null && version !== p.version) problems.push(`${at}: version is ${p.version} but the history ends at v${version}`)
    if (state && state !== p.status) problems.push(`${at}: status is ${p.status} but the history ends at ${state}`)
    if (AUTHORITATIVE.has(p.status) && !(p.history || []).some((h) => h.version === p.version && h.status === p.status && h.by)) {
      problems.push(`${at}: ${p.status} with no person recorded as approving v${p.version}`)
    }
    if (p.status === 'experimental' && !(p.scope || []).length) problems.push(`${at}: experimental needs an explicit scope`)
    if (['deprecated', 'superseded'].includes(p.status) && !p.replacedBy) problems.push(`${at}: ${p.status} needs replacedBy`)
    // A canonical reference that no longer points at real code teaches the wrong thing.
    for (const r of p.references || []) {
      const abs = path.join(repo, r.path || '')
      if (!r.path || !fs.existsSync(abs)) { problems.push(`${at}: reference ${r.path} does not exist`); continue }
      if (r.symbol && !fs.readFileSync(abs, 'utf8').includes(r.symbol)) problems.push(`${at}: ${r.path} no longer contains ${r.symbol}`)
      if (r.revision && !git(repo, ['cat-file', '-e', `${r.revision}^{commit}`]).ok) {
        problems.push(`${at}: reference revision ${r.revision} is not in this repository`)
      }
    }
  }
  for (const p of patterns) {
    for (const id of [...(p.related || []), ...(p.conflicts || []), ...(p.replacedBy ? [p.replacedBy] : [])]) {
      if (!byId.has(id)) problems.push(`${p.file}: names unknown pattern "${id}"`)
    }
  }
  exceptions.forEach((e, i) => {
    const at = `${path.join(PATTERNS_REL, EXCEPTIONS_FILE)}[${i}]`
    problems.push(...validate('exception', e, at))
    const p = byId.get(e.pattern)
    if (!p) problems.push(`${at}: names unknown pattern "${e.pattern}"`)
    else if (p.version !== e.version) problems.push(`${at}: granted against ${e.pattern} v${e.version}, which is now v${p.version}`)
    if (expired(e, now)) problems.push(`${at}: expired on ${e.expires}; renew it or follow the pattern`)
  })
  return problems
}

// Versions a plan pinned that are no longer what the catalog holds. The plan stays valid; the person
// sees that the rule moved under it.
export function stalePins(plan, patterns) {
  const byId = new Map(patterns.map((p) => [p.id, p]))
  return ((plan && plan.patterns) || []).flatMap((pin) => {
    const p = byId.get(pin.id)
    if (!p) return [{ id: pin.id, pinned: pin.version, now: null, status: 'missing' }]
    if (p.version !== pin.version || !AUTHORITATIVE.has(p.status)) return [{ id: pin.id, pinned: pin.version, now: p.version, status: p.status }]
    return []
  })
}

// ── Readable view ───────────────────────────────────────────────────────────

export function render(p) {
  const list = (title, items) => (items && items.length ? `\n## ${title}\n${items.map((x) => `- ${x}`).join('\n')}\n` : '')
  return `# ${p.name} (${p.id} v${p.version}, ${p.status})\n\n${p.problem}\n` +
    (p.scope && p.scope.length ? `\nApplies in: ${p.scope.join(', ')}\n` : '') +
    list('Use when', p.appliesWhen) + list('Do not use when', p.notWhen) +
    (p.rationale ? `\n## Why\n${p.rationale}\n` : '') +
    list('Constraints', (p.constraints || []).map((c) => `${c.mandatory ? '**Must**' : 'Should'} (${c.id}): ${c.rule}` +
      ` — ${c.check === 'judgment' ? 'a reviewer judges this' : `checked by ${c.check}`}`)) +
    list('Allowed variations', p.variations) +
    list('Never', (p.prohibited || []).map((x) => typeof x === 'string' ? x
      : `${x.approach}${x.consequence ? ` — ${x.consequence}` : ''}${x.instead ? `. Instead: ${x.instead}` : ''}` +
        `${x.detect ? ` (found by ${x.detect})` : ''}`)) +
    list('Code to read', (p.references || []).map((r) => `${r.counter ? 'Do not copy: ' : ''}\`${r.path}${r.symbol ? `::${r.symbol}` : ''}\`` +
      `${r.revision ? ` at ${r.revision.slice(0, 10)}` : ''}${r.why ? ` — ${r.why}` : ''}`)) +
    (p.tradeoffs ? `\n## Trade-offs\n${p.tradeoffs}\n` : '') +
    list('Other approaches found', (p.alternatives || []).map((a) => typeof a === 'string' ? a
      : `${a.approach}${a.strengths ? ` — good: ${a.strengths}` : ''}${a.weaknesses ? `; bad: ${a.weaknesses}` : ''}`)) +
    list('Related', p.related) + list('Conflicts with', p.conflicts) +
    `\nOwner: ${p.owner || 'none'}\n` +
    list('History', (p.history || []).map((h) => `v${h.version} ${h.status} by ${h.by || 'nobody'} on ${h.at}${h.note ? ` — ${h.note}` : ''}`))
}

// ── Changes a person makes ──────────────────────────────────────────────────

const writeJson = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n')

export function setStatus(repo, id, next, { by, note, replacedBy, now = today() }) {
  if (!by) throw new UsageError('status needs --by <person>: only a person moves a pattern')
  const file = path.join(repo, PATTERNS_REL, `${id}.json`)
  if (!fs.existsSync(file)) throw new UsageError(`no pattern ${id}`)
  const p = readJson(file)
  const last = (p.history || []).at(-1)
  // A version with no history yet is new: it is proposed first, like any other idea.
  const from = last && last.version === p.version ? p.status : 'discovered'
  if (!(TRANSITIONS[from] || []).includes(next)) {
    throw new UsageError(`${id} v${p.version} is ${from}; it can move to ${(TRANSITIONS[from] || []).join(', ') || 'nothing'}, not ${next}`)
  }
  if (['deprecated', 'superseded'].includes(next) && !replacedBy) throw new UsageError(`${next} needs --replaced-by <id>`)
  p.status = next
  if (replacedBy) p.replacedBy = replacedBy
  p.history = [...(p.history || []), { version: p.version, status: next, by, at: now, ...(note ? { note } : {}) }]
  writeJson(file, p)
  return p
}

export function addException(repo, id, fields, now = today()) {
  const missing = ['scope', 'reason', 'alternative', 'impact', 'by', 'expires'].filter((k) => !fields[k])
  if (missing.length) throw new UsageError(`except needs ${missing.map((k) => `--${k}`).join(', ')}`)
  const { patterns, exceptions } = loadPatterns(repo)
  const p = patterns.find((x) => x.id === id)
  if (!p || p.status !== 'approved') throw new UsageError(`${id} is not an approved pattern`)
  const ex = { schema: 'exception/1', pattern: id, version: p.version, scope: [fields.scope], reason: fields.reason,
    alternative: fields.alternative, impact: fields.impact, approver: fields.by, granted: now, expires: fields.expires,
    ...(fields.followUp ? { followUp: fields.followUp } : {}) }
  writeJson(path.join(repo, PATTERNS_REL, EXCEPTIONS_FILE), [...exceptions, ex])
  // Two or more live exceptions to one pattern are a sign the pattern may be wrong — say so; never change it.
  const live = [...exceptions, ex].filter((e) => e.pattern === id && !expired(e, now)).length
  return { exception: ex, reconsider: live >= 2 ? `${id} now has ${live} live exceptions; consider revising it` : null }
}

// ── Main ────────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const [command, ...rest] = argv
  const opts = { command, positional: [], repo: process.cwd() }
  const valued = new Set(['--repo', '--status', '--files', '--text', '--limit', '--plan', '--by', '--note', '--replaced-by',
    '--scope', '--reason', '--alternative', '--impact', '--expires', '--follow-up'])
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]
    if (valued.has(a)) {
      const v = rest[i + 1]
      if (v === undefined || v.startsWith('--')) throw new UsageError(`${a} needs a value`)
      opts[a.slice(2).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = v
      i++
    } else if (a.startsWith('--')) throw new UsageError(`unknown argument ${a}`)
    else opts.positional.push(a)
  }
  return opts
}

function run(opts) {
  const repo = path.resolve(opts.repo)
  const catalog = loadPatterns(repo)
  const [id, next] = opts.positional
  switch (opts.command) {
    case 'list':
      return { code: 0, out: catalog.patterns.filter((p) => !opts.status || p.status === opts.status)
        .map((p) => ({ id: p.id, version: p.version, name: p.name, status: p.status, category: p.category })) }
    case 'show': {
      const p = catalog.patterns.find((x) => x.id === id)
      if (!p) throw new UsageError(`no pattern ${id}`)
      return { code: 0, text: render(p) }
    }
    case 'match':
      return { code: 0, out: match(catalog, { files: (opts.files || '').split(',').filter(Boolean), text: opts.text,
        limit: Number(opts.limit) || 5, today: today() }) }
    case 'validate': {
      const problems = check(repo, catalog)
      return { code: problems.length ? 1 : 0, out: { patterns: catalog.patterns.length, problems } }
    }
    case 'pins': {
      if (!opts.plan) throw new UsageError('pins needs --plan <plan.json>')
      const stale = stalePins(readJson(opts.plan), catalog.patterns)
      return { code: stale.length ? 1 : 0, out: { stale } }
    }
    case 'status':
      if (!id || !next) throw new UsageError('usage: patterns.mjs status <id> <new status> --by <person>')
      return { code: 0, out: setStatus(repo, id, next, { by: opts.by, note: opts.note, replacedBy: opts.replacedBy }) }
    case 'except':
      if (!id) throw new UsageError('usage: patterns.mjs except <id> --scope <glob> ...')
      return { code: 0, out: addException(repo, id, opts) }
    default:
      throw new UsageError('usage: patterns.mjs list|show|match|validate|pins|status|except (see the header of this file)')
  }
}

const invokedDirectly = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])
if (invokedDirectly) {
  try {
    const { code, out, text } = run(parseArgs(process.argv.slice(2)))
    process.stdout.write(text !== undefined ? text : JSON.stringify(out) + '\n')
    process.exit(code)
  } catch (e) {
    if (!(e instanceof UsageError)) throw e
    process.stderr.write(`patterns: ${e.message}\n`)
    process.exit(2)
  }
}
