#!/usr/bin/env node
// Engineering decision review: the few consequential choices in a plan, reviewed one at a time instead of
// reading the whole plan. The Architect writes them in `plan.json` (`decisions`); this script keeps their
// review state beside it in `decisions.json`, draws the review page, applies the reviewer's answers, and
// hands the approved choices to the build.
//
//   node decisions.mjs sync    --run-dir <dir> [--now <iso>]        # after each plan: carry answers forward, mark what moved
//   node decisions.mjs page    --run-dir <dir> [--out <file>] [--standalone]
//   node decisions.mjs answer  --run-dir <dir> --file <answers.json> --by <person> [--now <iso>]
//   node decisions.mjs check   --run-dir <dir>                      # may the build start? exit 1 names what blocks it
//   node decisions.mjs handoff --run-dir <dir>                      # the approved choices, for the build agents
//
// Classes (the Architect's): `required` blocks the build until a person decides; `recommended` goes with
// its recommendation unless a person changes it; `inherited` is settled by an approved pattern, so nobody
// is asked; `delegated` is the engineer's call inside its constraints; `informational` asks nothing.
//
// States: proposed, reviewing, approved, rejected, delegated, deferred, stale, superseded. An approval
// names the option, the person and the decision's revision. When a revised plan changes a decision, only
// that decision's approval and the approvals of decisions that depend on it become `stale`; every other
// approval stands. An answer given to an older revision of a decision is refused, never applied.
//
// A comment is never an approval, and a draft (`final: false`) changes no state: it is kept as history.
//
// Exit codes: 0 ok, 1 the build may not start (check) or an answer was refused (answer), 2 usage error.

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { UsageError, git, revOf } from './harness.mjs'
import { renderPage } from './decisions-page.mjs'

export { revOf }

export const CLASSES = ['required', 'recommended', 'inherited', 'delegated', 'informational']
export const ACTIONS = ['approve', 'select', 'constrain', 'custom', 'clarify', 'redesign', 'delegate', 'defer', 'reject', 'comment']
const STATE_FILE = 'decisions.json'
const SETTLED = new Set(['approved', 'delegated'])
// A field nobody set is left out, not written as null.
const clean = (e) => Object.fromEntries(Object.entries(e).filter(([, v]) => v !== null && v !== undefined))

const arr = (v) => (Array.isArray(v) ? v : [])
const txt = (v) => (typeof v === 'string' ? v.trim() : '')

const readJson = (file, what) => {
  if (!fs.existsSync(file)) throw new UsageError(`no ${what} at ${file}`)
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch (e) { throw new UsageError(`${file} is not valid JSON: ${e.message}`) }
}

// The decisions the plan holds, each with the revision a reviewer answers against.
export function planDecisions(plan) {
  return arr(plan && plan.decisions).filter((d) => d && txt(d.id) && txt(d.question)).map((d) => ({ ...d, rev: revOf(d) }))
}

const optionOf = (d, id) => arr(d.options).find((o) => o && o.id === id) || null
// What the plan builds for a decision: its recommended option and that option's summary. When this moves,
// approvals of the decision and of everything that rests on it no longer hold. A rewording elsewhere does not.
const pickOf = (d) => revOf([d.recommended, optionOf(d, d.recommended) && txt(optionOf(d, d.recommended).summary)])

// ── Keeping state across plan revisions ─────────────────────────────────────

// The state a decision is in before any person answers it.
function initial(d, now) {
  if (d.class === 'inherited' && txt(d.pattern)) return { state: 'approved', option: d.recommended, by: `pattern ${d.pattern}`, at: now }
  if (d.class === 'delegated') return { state: 'delegated', option: null, by: 'plan', at: now }
  return { state: 'proposed', option: null, by: null, at: null }
}
// A state nobody answered: the plan or a pattern set it, so a revised plan recomputes it.
const unanswered = (e) => !e || ['superseded', 'proposed'].includes(e.state) || e.by === 'plan' || /^pattern /.test(e.by || '')

export function sync(plan, prev, now, baseline = null) {
  const old = new Map(arr(prev && prev.decisions).map((e) => [e.id, e]))
  const current = planDecisions(plan)
  const ids = new Set(current.map((d) => d.id))
  const moved = new Set()   // decisions whose built option changed in this revision
  const out = []
  const mark = (e, state, why) => { e.state = state; e.history.push({ at: now, state, why }) }
  for (const d of current) {
    const was = old.get(d.id)
    const pick = pickOf(d)
    if (was && was.state !== 'superseded' && was.pick !== pick) moved.add(d.id)
    if (unanswered(was)) {
      out.push({ id: d.id, rev: d.rev, pick, ...initial(d, now), constraints: was ? arr(was.constraints) : [], history: was ? arr(was.history) : [] })
      continue
    }
    const e = { ...was, rev: d.rev, pick, history: [...arr(was.history)] }
    const changed = moved.has(d.id)
    if (was.state === 'reviewing' && was.option && d.recommended === was.option) mark(e, 'approved', 'the plan now builds the chosen option')
    else if (was.state === 'reviewing' && was.rev !== d.rev) mark(e, 'proposed', 'the Architect revised this decision; look again')
    else if (['approved', 'delegated'].includes(was.state) && changed) mark(e, 'stale', 'the decision changed after it was answered')
    else if (['rejected', 'deferred'].includes(was.state) && changed) mark(e, 'proposed', 'the plan now recommends another option')
    out.push(e)
  }
  // A foundational change reaches only the decisions that rest on it, however far down.
  let grew = true
  while (grew) {
    grew = false
    for (const d of current) {
      if (moved.has(d.id) || !arr(d.dependsOn).some((p) => moved.has(p))) continue
      moved.add(d.id)
      grew = true
      const e = out.find((x) => x.id === d.id)
      if (SETTLED.has(e.state) && !unanswered(e)) mark(e, 'stale', `${arr(d.dependsOn).filter((p) => moved.has(p)).join(', ')} changed`)
    }
  }
  for (const was of old.values()) {
    if (ids.has(was.id) || was.state === 'superseded') continue
    out.push({ ...was, state: 'superseded', history: [...arr(was.history), { at: now, state: 'superseded', why: 'no longer in the plan' }] })
  }
  return { schema: 'decisions/1', plan: revOf(plan), baseline: baseline || (prev && prev.baseline) || null,
    decisions: out.map((e) => clean({ schema: 'decision/1', ...e })), reviews: arr(prev && prev.reviews) }
}

// ── What blocks the build ───────────────────────────────────────────────────

export function contradictions(plan, state) {
  const ds = planDecisions(plan)
  const byId = new Map(ds.map((d) => [d.id, d]))
  const entry = new Map(arr(state && state.decisions).map((e) => [e.id, e]))
  const out = []
  // A cycle has no foundation to decide first.
  const seen = new Set(), stack = new Set(), paired = new Set()
  const visit = (id, trail) => {
    if (stack.has(id)) { out.push({ kind: 'cycle', ids: [...trail.slice(trail.indexOf(id)), id], why: 'these decisions depend on each other in a circle' }); return }
    if (seen.has(id) || !byId.has(id)) return
    seen.add(id); stack.add(id)
    for (const p of arr(byId.get(id).dependsOn)) visit(p, [...trail, id])
    stack.delete(id)
  }
  ds.forEach((d) => visit(d.id, []))
  for (const d of ds) {
    for (const p of arr(d.dependsOn)) {
      if (!byId.has(p)) out.push({ kind: 'missing', ids: [d.id, p], why: `${d.id} depends on ${p}, which is not in the plan` })
    }
    const e = entry.get(d.id)
    if (!e || !SETTLED.has(e.state)) continue
    for (const p of arr(d.dependsOn)) {
      const pe = entry.get(p)
      if (pe && ['rejected', 'deferred'].includes(pe.state)) out.push({ kind: 'foundation', ids: [d.id, p], why: `${d.id} is settled but rests on ${p}, which is ${pe.state}` })
    }
    // Two chosen options the Architect marked as unable to coexist.
    const chosen = optionOf(d, e.option || d.recommended)
    for (const x of arr(chosen && chosen.excludes)) {
      const [oid, opt] = String(x).split(':')
      const oe = entry.get(oid), od = byId.get(oid)
      const pair = [d.id, oid].sort().join('|')
      if (od && oe && SETTLED.has(oe.state) && (oe.option || od.recommended) === opt && !paired.has(pair)) {
        paired.add(pair)
        out.push({ kind: 'excludes', ids: [d.id, oid], why: `${d.id} option ${chosen.id} cannot be built with ${oid} option ${opt}` })
      }
    }
  }
  return out
}

export function blocking(plan, state) {
  const entry = new Map(arr(state && state.decisions).map((e) => [e.id, e]))
  return planDecisions(plan).filter((d) => {
    const e = entry.get(d.id)
    if (!e) return d.class === 'required'
    if (['stale', 'reviewing', 'rejected'].includes(e.state)) return true
    return d.class === 'required' && !SETTLED.has(e.state)
  }).map((d) => d.id)
}

// ── Applying the reviewer's answers ─────────────────────────────────────────

// The one line the Architect gets for an answer that changes the plan.
function revision(d, a) {
  const opt = optionOf(d, a.option)
  switch (a.action) {
    case 'select': return `${d.id} (${d.question}): build option ${a.option} — ${opt ? opt.summary : ''} — instead of ${d.recommended}. Rewrite the steps and diagrams for it, and mark ${a.option} recommended.`
    case 'custom': return `${d.id} (${d.question}): the reviewer proposes another option — ${a.text}. Add it as an option, weigh it against the others with evidence, and recommend what the evidence supports.`
    case 'clarify': return `${d.id} (${d.question}): the reviewer asks — ${a.text}. Answer from the repository and add the question and answer to this decision's \`clarifications\`.`
    case 'redesign': return `${d.id} (${d.question}): the reviewer asks for a redesign — ${a.text}.`
    case 'reject': return `${d.id} (${d.question}): the reviewer rejected option ${d.recommended}${a.text ? ` — ${a.text}` : ''}. Remove it, and recommend another option or say why none fits.`
    default: return null
  }
}

export function apply(plan, state, answers, by, now) {
  if (!txt(by)) throw new UsageError('answer needs --by <person>: only a person decides')
  const ds = new Map(planDecisions(plan).map((d) => [d.id, d]))
  const next = { ...state, decisions: arr(state.decisions).map((e) => ({ ...e, history: [...arr(e.history)] })) }
  const final = answers.final !== false
  const result = { applied: [], refused: [], revise: [], comments: [] }
  for (const a of arr(answers.answers)) {
    const d = ds.get(a && a.id)
    const e = next.decisions.find((x) => x.id === (a && a.id))
    if (!d || !e) { result.refused.push({ id: a && a.id, why: 'no such decision in the current plan' }); continue }
    if (!ACTIONS.includes(a.action)) { result.refused.push({ id: d.id, why: `unknown action "${a.action}"` }); continue }
    // An answer to an older revision is refused: the reviewer did not see what the plan says now.
    if (a.rev !== d.rev) { result.refused.push({ id: d.id, why: 'the decision changed since this answer was given; review it again' }); continue }
    if (a.action === 'select' && !optionOf(d, a.option)) { result.refused.push({ id: d.id, why: `no option "${a.option}"` }); continue }
    if (['constrain', 'custom', 'clarify', 'redesign'].includes(a.action) && !txt(a.text)) { result.refused.push({ id: d.id, why: `${a.action} needs text` }); continue }
    const note = { at: now, by, action: a.action, ...(a.option ? { option: a.option } : {}), ...(txt(a.text) ? { text: txt(a.text) } : {}), rev: d.rev, final }
    if (txt(a.comment)) result.comments.push(`${d.id}: ${txt(a.comment)}`)
    if (!final || a.action === 'comment') {
      e.history.push({ ...note, ...(txt(a.comment) ? { comment: txt(a.comment) } : {}) })
      continue
    }
    const set = (s, extra = {}) => { Object.assign(e, { state: s, by, at: now, ...extra }); e.history.push({ ...note, state: s }) }
    const option = a.action === 'select' ? a.option : d.recommended
    if (a.action === 'approve' || (a.action === 'select' && a.option === d.recommended)) set('approved', { option })
    else if (a.action === 'constrain') set('approved', { option, constraints: [...arr(e.constraints), txt(a.text)] })
    else if (a.action === 'select') set('reviewing', { option })
    else if (a.action === 'delegate') set('delegated', { option: null })
    else if (a.action === 'defer') set('deferred')
    else if (a.action === 'reject') set('rejected', { option: d.recommended })
    else set('reviewing', { option: null })
    const line = revision(d, a)
    if (line) result.revise.push(line)
    result.applied.push({ id: d.id, state: e.state })
  }
  next.decisions = next.decisions.map(clean)
  next.reviews = [...arr(state.reviews), { at: now, by, final, answered: arr(answers.answers).length,
    ...(typeof answers.minutes === 'number' ? { minutes: answers.minutes } : {}) }]
  return { state: next, result }
}

// ── The build's view ────────────────────────────────────────────────────────

// What each build agent must hold to: the chosen option, its constraints, what it must not build instead,
// what is left to the engineer, and how to verify it. Small enough to travel in every prompt.
export function handoff(plan, state) {
  const entry = new Map(arr(state && state.decisions).map((e) => [e.id, e]))
  const block = new Set(blocking(plan, state))
  return planDecisions(plan).filter((d) => d.class !== 'informational').map((d) => {
    const e = entry.get(d.id) || {}
    const chosen = e.state === 'delegated' ? null : optionOf(d, e.option || d.recommended)
    return {
      id: d.id, question: d.question, class: d.class, state: e.state || 'proposed',
      ...(chosen ? { chosen: `${chosen.id}: ${chosen.summary}` } : {}),
      constraints: [...arr(d.constraints), ...arr(e.constraints)],
      notThese: arr(d.options).filter((o) => o && (!chosen || o.id !== chosen.id)).map((o) => `${o.id}: ${o.summary}`),
      ...(txt(d.verify) ? { verify: d.verify } : {}),
      ...(block.has(d.id) ? { blocking: true } : {}),
    }
  })
}

export function status(plan, state) {
  const counts = {}
  for (const e of arr(state && state.decisions)) if (e.state !== 'superseded') counts[e.state] = (counts[e.state] || 0) + 1
  const byClass = {}
  for (const d of planDecisions(plan)) byClass[d.class] = (byClass[d.class] || 0) + 1
  const reviews = arr(state && state.reviews)
  return { decisions: planDecisions(plan).length, byClass, states: counts, blocking: blocking(plan, state),
    contradictions: contradictions(plan, state),
    reviewMinutes: reviews.reduce((n, r) => n + (typeof r.minutes === 'number' ? r.minutes : 0), 0) }
}

// ── Main ────────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const [command, ...rest] = argv
  const opts = { command, standalone: false }
  const valued = new Set(['--run-dir', '--out', '--file', '--by', '--now'])
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]
    if (a === '--standalone') opts.standalone = true
    else if (valued.has(a)) {
      const v = rest[i + 1]
      if (v === undefined || v.startsWith('--')) throw new UsageError(`${a} needs a value`)
      opts[a.slice(2).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = v
      i++
    } else throw new UsageError(`unknown argument ${a}`)
  }
  if (!opts.runDir) throw new UsageError('--run-dir is required')
  return opts
}

async function main(opts) {
  const dir = path.resolve(opts.runDir)
  const plan = readJson(path.join(dir, 'plan.json'), 'plan')
  const stateFile = path.join(dir, STATE_FILE)
  const now = opts.now || new Date().toISOString()
  const loadState = () => readJson(stateFile, `${STATE_FILE} (run sync first)`)
  const save = (s) => fs.writeFileSync(stateFile, JSON.stringify(s, null, 2) + '\n')
  switch (opts.command) {
    case 'sync': {
      const prev = fs.existsSync(stateFile) ? loadState() : null
      const head = git(process.cwd(), ['rev-parse', 'HEAD'])
      const s = sync(plan, prev, now, head.ok ? head.out.trim() : null)
      save(s)
      return { code: 0, out: status(plan, s) }
    }
    case 'page': {
      const out = opts.out || path.join(dir, 'decisions.html')
      const state = loadState()
      fs.writeFileSync(out, renderPage(plan, planDecisions(plan), state, status(plan, state), { standalone: opts.standalone }))
      return { code: 0, out: { page: out } }
    }
    case 'answer': {
      if (!opts.file) throw new UsageError('answer needs --file <answers.json>')
      const { state, result } = apply(plan, loadState(), readJson(path.resolve(opts.file), 'answers'), opts.by, now)
      save(state)
      const out = { ...result, ...status(plan, state) }
      return { code: result.refused.length ? 1 : 0, out }
    }
    case 'check': {
      const out = status(plan, loadState())
      return { code: out.blocking.length || out.contradictions.length ? 1 : 0, out }
    }
    case 'handoff':
      return { code: 0, out: handoff(plan, loadState()) }
    default:
      throw new UsageError('usage: decisions.mjs sync|page|answer|check|handoff --run-dir <dir> (see the header of this file)')
  }
}

const invokedDirectly = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])
if (invokedDirectly) {
  try {
    const { code, out } = await main(parseArgs(process.argv.slice(2)))
    process.stdout.write(JSON.stringify(out) + '\n')
    process.exit(code)
  } catch (e) {
    if (!(e instanceof UsageError)) throw e
    process.stderr.write(`decisions: ${e.message}\n`)
    process.exit(2)
  }
}
