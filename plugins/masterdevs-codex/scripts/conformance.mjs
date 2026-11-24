#!/usr/bin/env node
// Design conformance: does the code that was built keep the design a person approved? It checks the code,
// never the implementer's account of it, and it never changes the design to match the code.
//
//   node conformance.mjs prepare  --run-dir <dir> [--repo <dir>] [--since build]
//   node conformance.mjs record   --run-dir <dir> [--repo <dir>] [--since build] [--file <judgments.json>]
//                                 [--out <dir>] [--standalone]
//   node conformance.mjs status   --run-dir <dir> [--repo <dir>] [--out <dir>]
//   node conformance.mjs feedback --run-dir <dir> [--out <dir>] --file <answer.json> --by <person>
//
// The approved design is the plan a person approved for the build (plan.json and the `build` checkpoint),
// the review state of its decisions (decisions.json), and the repository patterns the plan pinned. Each is
// turned into requirements (`requirement/1`): what must be there, what must not, what variation is allowed,
// and how it is checked. Examples, evidence and recommendations that were not chosen never become
// requirements.
//
// `prepare` prints what an evaluator needs: the requirements, the results of the deterministic checks (the
// repository's own rules for a requirement that names one), consequential changes the plan does not name
// (from the structural review, when the repository has extractors), conflicts, and gaps in the evidence.
// The evaluator (references/conformance.md) judges the rest by reading the code. `record` checks the
// evaluator's answers against the evidence, binds the result to the design revision and the head tree,
// keeps every earlier result, and writes conformance.json, conformance.md and conformance.html to --out
// (default <run-dir>/conformance). `status` says whether the newest result still holds, and which
// requirements a later change to the design or the code reopened.
//
// Exit codes: 0 conforms (status: and still current), 1 it does not or it is out of date, 2 usage error.

import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { UsageError, git, revOf, treeFingerprint, changesBetween, globMatch, checkpointTree } from './harness.mjs'
import { planDecisions, contradictions } from './decisions.mjs'
import { loadPatterns } from './patterns.mjs'
import { loadRules, runAll } from './fitness.mjs'
import { loadExtractors, structuralReview } from './structure.mjs'
import { arr, txt, esc, tag, diagramHtml, mermaidOf, pageHtml, sendBar } from './page.mjs'

export const STATUSES = ['satisfied', 'permitted variation', 'approved exception', 'partially satisfied', 'violated',
  'not implemented', 'not applicable', 'unverifiable', 'conflicting requirement']
const MET = new Set(['satisfied', 'permitted variation', 'approved exception', 'not applicable'])
const DEVIATES = new Set(['partially satisfied', 'violated', 'not implemented', 'conflicting requirement'])
const OUT_FILE = 'conformance.json'
const today = () => new Date().toISOString().slice(0, 10)
const fileOf = (ref) => txt(ref).trim().split(':')[0]
const norm = (s) => txt(s).toLowerCase().replace(/\s+/g, ' ').trim()
const expectedOf = (r) => r.expects || (r.prohibits.length ? `none of: ${r.prohibits.join('; ')}` : '')
const inScope = (r, file) => !r.scope.length || r.scope.some((g) => g === file || globMatch(g, file))

// ── The approved design, as requirements ───────────────────────────────────

export function requirementsOf(plan, state, { patterns = [], exceptions = [] } = {}, ruleIds = new Set(), now = today()) {
  const out = []
  const entry = new Map(arr(state && state.decisions).map((e) => [e.id, e]))
  const verifyOf = (check) => (ruleIds.has(txt(check).trim())
    ? { strategy: 'deterministic', check: txt(check).trim() }
    : { strategy: 'judgment', ...(txt(check).trim() ? { how: txt(check).trim() } : {}) })
  for (const d of planDecisions(plan)) {
    if (d.class === 'informational') continue
    const e = entry.get(d.id) || {}
    const st = e.state || (d.class === 'delegated' ? 'delegated' : 'proposed')
    const scope = [...new Set(arr(d.diagrams).flatMap((g) => arr(g && g.nodes)).map((n) => fileOf(n && n.ref)).filter(Boolean))]
    const base = { decision: d.id, category: 'design', scope, prohibits: [], variation: null, exceptions: [],
      source: { kind: 'decision', id: d.id, revision: d.rev, approvedBy: e.by || 'the plan stop' } }
    const constraints = [...arr(d.constraints), ...arr(e.constraints)].map((c) => txt(c).trim()).filter(Boolean)
    const constraint = (c, i, extra = {}) => ({ ...base, id: `${d.id}.C${i + 1}`, mandatory: true, expects: c, verify: verifyOf(''), ...extra })
    // A delegated choice is the engineer's: only its constraints bind, and any option inside them is fine.
    if (st === 'delegated') {
      constraints.forEach((c, i) => out.push(constraint(c, i, { variation: 'any option inside this constraint (delegated)', delegated: true })))
      continue
    }
    if (st === 'deferred') {
      out.push({ ...base, id: d.id, mandatory: false, expects: null, verify: verifyOf(''), unresolved: 'deferred: nothing to build yet' })
      continue
    }
    // A recommended decision nobody changed was approved with the plan; any other open state was never approved.
    const approved = st === 'approved' || (st === 'proposed' && d.class === 'recommended')
    if (!approved) {
      out.push({ ...base, id: d.id, mandatory: true, expects: null, verify: verifyOf(''), unresolved: `${st}: no approved choice` })
      continue
    }
    const chosenId = e.option || d.recommended
    const chosen = arr(d.options).find((o) => o && o.id === chosenId)
    out.push({ ...base, id: d.id, mandatory: true, chosen: chosenId,
      expects: chosen ? `${chosen.id}: ${txt(chosen.summary)}` : `option ${chosenId}`,
      prohibits: arr(d.options).filter((o) => o && o.id !== chosenId).map((o) => `${o.id}: ${txt(o.summary)}`),
      verify: verifyOf(d.verify) })
    constraints.forEach((c, i) => out.push(constraint(c, i)))
  }
  for (const pin of arr(plan && plan.patterns)) {
    const p = patterns.find((x) => x.id === pin.id)
    const approval = p && arr(p.history).filter((h) => h.status === 'approved').pop()
    const source = { kind: 'pattern', id: pin.id, version: pin.version, approvedBy: approval ? approval.by : null }
    const base = { pattern: pin.id, category: (p && p.category) || 'pattern', scope: arr(p && p.scope), prohibits: [],
      exceptions: [], source }
    if (!p || p.version !== pin.version || p.status !== 'approved') {
      out.push({ ...base, id: pin.id, mandatory: true, expects: null, variation: null, verify: verifyOf(''),
        unresolved: !p ? 'the pinned pattern no longer exists' : `the plan pinned version ${pin.version}; the pattern is now version ${p.version}, ${p.status}` })
      continue
    }
    // A departure the plan stated in the pin was approved with the plan; a live exception permits one in its scope.
    const variation = txt(pin.deviation).trim() ? `approved at the plan stop: ${txt(pin.deviation).trim()}` : null
    const live = exceptions.filter((x) => x.pattern === p.id && x.version === p.version && !(x.expires < now))
    for (const c of arr(p.constraints)) {
      if (!c || !txt(c.id)) continue
      out.push({ ...base, id: `${p.id}.${c.id}`, mandatory: !!c.mandatory, expects: txt(c.rule), variation, exceptions: live, verify: verifyOf(c.check) })
    }
    arr(p.prohibited).forEach((x, i) => out.push({ ...base, id: `${p.id}.P${i + 1}`, mandatory: true, expects: null,
      prohibits: [txt(x.approach)], ...(txt(x.detect) ? { detect: txt(x.detect) } : {}), variation, exceptions: live, verify: verifyOf('') }))
  }
  return out.map((r) => ({ schema: 'requirement/1', ...r }))
}

// What a person approved, as one revision: any change to it reopens the result.
const shapeOf = (r) => ({ id: r.id, source: r.source, mandatory: r.mandatory, expects: r.expects, prohibits: r.prohibits,
  variation: r.variation, scope: r.scope, unresolved: r.unresolved || null })
export const designRevision = (requirements) => revOf(requirements.map(shapeOf))

// Requirements that cannot all hold: the decisions' own contradictions, and an approved choice that a pinned
// pattern prohibits.
export function conflictsOf(plan, state, requirements) {
  const out = contradictions(plan, state).map((c) => ({ ids: c.ids, why: c.why }))
  for (const r of requirements.filter((x) => x.source.kind === 'decision' && x.expects && x.chosen)) {
    for (const q of requirements.filter((x) => x.source.kind === 'pattern')) {
      for (const p of q.prohibits) {
        if (norm(p) && norm(r.expects).includes(norm(p))) out.push({ ids: [r.id, q.id], why: `${r.id} chooses "${r.expects}", which ${q.id} prohibits` })
      }
    }
  }
  return out
}

// ── Deterministic evidence ──────────────────────────────────────────────────

// A requirement whose check names one of the repository's rules is settled by that rule's own run.
function fromRule(rec) {
  const evidence = arr(rec.evidence).map((e) => e.observation).filter(Boolean)
  const excepted = arr(rec.violations && rec.violations.excepted)
  if (rec.outcome === 'failed') return { status: 'violated', evidence, remediation: rec.remediation, by: `rule ${rec.check}` }
  if (rec.outcome === 'passed') return excepted.length
    ? { status: 'approved exception', evidence: excepted, by: `rule ${rec.check}` }
    : { status: 'satisfied', evidence, by: `rule ${rec.check}` }
  if (rec.outcome === 'skipped') return { status: 'not applicable', evidence: [rec.reason || 'no file in scope changed'], by: `rule ${rec.check}` }
  return { status: 'unverifiable', evidence: [`rule ${rec.check} ${rec.outcome}: ${rec.reason || ''}`.trim()], by: `rule ${rec.check}` }
}

async function ruleChecks(repo, requirements, files) {
  const out = {}
  const ids = [...new Set(requirements.filter((r) => r.verify.strategy === 'deterministic').map((r) => r.verify.check))]
  for (const id of ids) {
    const { records } = await runAll(repo, { files, ruleId: id })
    for (const r of requirements.filter((x) => x.verify.check === id)) out[r.id] = fromRule(records[0])
  }
  return out
}

// Consequential changes no plan step names: a new or changed interface, model or workflow, anything that can
// break a caller, touches security, or adds a link to a part the plan does not name. A detail inside a
// delegated decision's scope is the engineer's call and is left out.
async function unexpectedOf(repo, base, head, plan, requirements) {
  if (!loadExtractors(repo).extractors.length) {
    return { unexpected: [], units: [], gap: 'no structure extractor: changes the plan does not name are judged from the diff alone' }
  }
  const review = await structuralReview(repo, { base: { revision: base }, head: { revision: head }, plan })
  const delegated = requirements.filter((r) => r.delegated)
  const isDelegated = (file) => delegated.some((r) => r.scope.length && inScope(r, file))
  const consequential = (c) => c.design === 'unexpected' && c.category !== 'tests'
    && (c.breaking || ['api', 'data', 'workflow'].includes(c.category) || arr(c.reasons).includes('security'))
  const changes = review.units.flatMap((u) => u.changes).filter((c) => consequential(c) && !isDelegated(c.file))
    .map((c) => ({ id: `${c.change}:${c.id}`, what: `${c.change} ${c.kind} ${c.name}`, category: c.category,
      ref: c.refs.head || c.refs.base, reasons: arr(c.reasons), breaking: !!c.breaking, file: c.file }))
  const links = review.units.flatMap((u) => u.relations).filter((r) => r.unexpected && !isDelegated(r.file))
    .map((r) => ({ id: `link:${r.from}|${r.kind}|${r.to}`, what: `new ${r.kind} link from ${r.fromName} to ${r.to}`,
      category: r.category, ref: r.ref, reasons: ['a new dependency the plan does not name'], breaking: false, file: r.file }))
  return { unexpected: [...changes, ...links], units: review.units,
    gap: review.outcome === 'partial' ? 'the structural review is partial: an extractor failed or some changed files are not covered' : null }
}

// Everything the evaluator and the record need, from the run directory and the repository as they are now.
export async function gather(repo, runDir, since = 'build') {
  const gaps = []
  const planFile = path.join(runDir, 'plan.json')
  const plan = fs.existsSync(planFile) ? readJson(planFile, 'plan') : null
  if (!plan) gaps.push('no plan.json: there is no approved design to check against')
  let base = null
  try { base = checkpointTree(runDir, since) } catch { gaps.push(`no "${since}" checkpoint: no plan was approved for a build in this run`) }
  const stateFile = path.join(runDir, 'decisions.json')
  const state = fs.existsSync(stateFile) ? readJson(stateFile, 'decision state') : null
  const requirements = plan ? requirementsOf(plan, state, loadPatterns(repo), new Set(loadRules(repo).map((r) => r.id))) : []
  if (plan && !requirements.length) gaps.push('the approved plan has no decisions or pinned patterns to check against')
  const head = treeFingerprint(repo)
  if (!head) throw new UsageError('cannot fingerprint the worktree')
  const files = base ? changesBetween(repo, base, head) : []
  const present = files.filter((f) => f.status !== 'D').map((f) => f.file)
  const checks = base ? await ruleChecks(repo, requirements, present) : {}
  const { unexpected, units, gap } = base && plan ? await unexpectedOf(repo, base, head, plan, requirements) : { unexpected: [], units: [], gap: null }
  if (gap) gaps.push(gap)
  const commit = git(repo, ['rev-parse', '--verify', '--quiet', 'HEAD'])
  return { plan, state, approved: !!(plan && base), base, head, commit: commit.ok ? commit.out.trim() : null,
    files: files.map((f) => f.file), requirements, revision: designRevision(requirements),
    checks, conflicts: plan ? conflictsOf(plan, state, requirements) : [], unexpected, units, gaps }
}

// ── Judging ─────────────────────────────────────────────────────────────────

// One result per requirement. A deterministic check outranks the evaluator; the evaluator's answer stands only
// when it cites evidence, and only for the code it read: a requirement whose files changed after it was judged
// is unverifiable again, unless an accepted quality fix (checked by a reviewer who did not write it) settled it.
export function judge(g, judgments, { remediated = new Set(), changedAfter = [] } = {}) {
  const answers = new Map(arr(judgments && judgments.results).map((j) => [j && j.requirement, j]))
  const conflicted = new Map(g.conflicts.flatMap((c) => c.ids.map((id) => [id, c.why])))
  const results = g.requirements.map((r) => {
    const out = (status, extra = {}) => ({ requirement: r.id, mandatory: r.mandatory, status, expected: expectedOf(r), source: r.source, scope: r.scope, ...extra })
    if (r.unresolved) return out(r.mandatory ? 'unverifiable' : 'not applicable', { reason: r.unresolved, by: 'the design' })
    if (conflicted.has(r.id)) return out('conflicting requirement', { reason: conflicted.get(r.id), by: 'the design' })
    if (remediated.has(r.id)) return out('satisfied', { evidence: ['fixed in a quality batch; a reviewer who did not write the fix accepted it'], by: 'quality', remediated: true })
    const check = g.checks[r.id]
    if (check && check.status !== 'not applicable') return out(check.status, { evidence: check.evidence, by: check.by, ...(check.remediation ? { remediation: check.remediation } : {}) })
    const j = answers.get(r.id)
    if (!j) return check ? out(check.status, { evidence: check.evidence, by: check.by }) : out('unverifiable', { reason: 'no evaluator judged it', by: 'record' })
    const evidence = arr(j.evidence).map(txt).filter(Boolean)
    const detail = { evidence, by: 'evaluator', ...pick(j, ['actual', 'significance', 'impact', 'reason', 'remediation', 'safe']) }
    if (!STATUSES.includes(j.status)) return out('unverifiable', { ...detail, reason: `the evaluator gave an unknown status "${txt(j.status)}"` })
    if (changedAfter.some((f) => inScope(r, f))) return out('unverifiable', { ...detail, reason: 'the code in its scope changed after it was judged' })
    if (['satisfied', 'permitted variation', 'partially satisfied'].includes(j.status) && !evidence.length) {
      return out('unverifiable', { ...detail, reason: `"${j.status}" without evidence` })
    }
    if (j.status === 'not applicable' && !txt(j.reason).trim()) return out('unverifiable', { ...detail, reason: '"not applicable" without a reason' })
    // A difference is permitted only where a person permitted it; a better idea still needs their approval.
    if (j.status === 'permitted variation' && !r.variation) return out('violated', { ...detail, reason: 'it differs from the approved design, and no variation was approved here' })
    if (j.status === 'approved exception') {
      const files = evidence.map(fileOf).filter(Boolean)
      const ex = r.exceptions.find((x) => files.length && files.every((f) => arr(x.scope).some((s) => s === f || globMatch(s, f))))
      if (!ex) return out('violated', { ...detail, reason: 'no live exception for this pattern version covers the cited files' })
      return out('approved exception', { ...detail, exception: { approver: ex.approver, scope: ex.scope, expires: ex.expires, reason: ex.reason } })
    }
    return out(j.status, detail)
  })
  // Consequential changes the plan does not name need a person, whatever the evaluator thinks of them.
  const notes = new Map(arr(judgments && judgments.unexpected).map((u) => [u && u.id, u]))
  const unexpected = [...g.unexpected, ...arr(judgments && judgments.unexpected)
    .filter((u) => u && txt(u.id) && !g.unexpected.some((x) => x.id === u.id))
    .map((u) => ({ id: u.id, what: txt(u.what) || u.id, ref: txt(u.ref), category: txt(u.category) || 'design', reasons: ['the evaluator found it in the diff'] }))]
    .map((u) => ({ ...u, ...pick(notes.get(u.id) || {}, ['beneficial', 'why']), needsApproval: true }))
  return { results, unexpected }
}

const pick = (o, keys) => Object.fromEntries(keys.filter((k) => o[k] !== undefined && o[k] !== '').map((k) => [k, o[k]]))

export function outcomeOf(g, results, unexpected) {
  const mandatory = results.filter((r) => r.mandatory)
  if (!g.approved) return 'insufficient'
  if (!mandatory.length && !unexpected.length) return 'insufficient'
  if (mandatory.some((r) => DEVIATES.has(r.status)) || unexpected.length) return 'deviates'
  if (mandatory.some((r) => r.status === 'unverifiable')) return 'insufficient'
  return 'conforms'
}

// What a person must choose, each with the default the report recommends.
function choicesOf(results, unexpected, conflicts) {
  const out = []
  for (const r of results.filter((x) => x.mandatory && !MET.has(x.status))) {
    if (r.status === 'conflicting requirement') continue
    if (r.status === 'unverifiable') {
      out.push({ id: r.requirement, ask: `No evidence settles ${r.requirement}: ${r.reason || ''}`.trim(), default: 'supply the evidence or run the check, then record again',
        other: r.source.kind === 'decision' ? 'answer the decision again' : 'update the plan\'s pin' })
      continue
    }
    out.push({ id: r.requirement, ask: `${r.requirement} is ${r.status}: expected ${r.expected}${r.actual ? `; found ${r.actual}` : ''}`,
      default: r.safe ? 'fix it in a quality batch' : 'fix the code to match the approved design',
      other: r.source.kind === 'pattern' ? `grant an exception: patterns.mjs except ${r.source.id} --scope <glob> --reason … --by <you>` : `change decision ${r.source.id} (a person's call, never the code's)` })
  }
  for (const c of conflicts) out.push({ id: c.ids.join(' & '), ask: `Requirements conflict: ${c.why}`, default: 'decide which one governs, then revise the plan', other: 'revise both' })
  for (const u of unexpected) {
    out.push({ id: u.id, ask: `Not in the approved design: ${u.what}${u.ref ? ` (${u.ref})` : ''}`,
      default: u.beneficial ? 'approve it as a new decision' : 'remove it', other: u.beneficial ? 'remove it' : 'approve it as a new decision' })
  }
  return out
}

export function recordRun(g, judgments, { remediated = new Set(), changedAfter = [], now = new Date().toISOString() } = {}) {
  const { results, unexpected } = judge(g, judgments, { remediated, changedAfter })
  const count = (f) => results.filter(f).length
  return {
    schema: 'conformance/1', at: now, outcome: outcomeOf(g, results, unexpected),
    design: { revision: g.revision, approved: g.approved, plan: g.plan ? revOf(g.plan) : null },
    head: { tree: g.head, ...(g.commit ? { commit: g.commit } : {}) },
    ...(judgments && txt(judgments.judgedAt) ? { judgedAt: judgments.judgedAt } : {}),
    counts: { requirements: results.length, mandatory: count((r) => r.mandatory), met: count((r) => r.mandatory && MET.has(r.status)),
      deviations: count((r) => r.mandatory && DEVIATES.has(r.status)) + unexpected.length,
      unverifiable: count((r) => r.mandatory && r.status === 'unverifiable'), unexpected: unexpected.length,
      advisory: count((r) => !r.mandatory && !MET.has(r.status)), remediated: count((r) => r.remediated) },
    results, unexpected, conflicts: g.conflicts, gaps: g.gaps,
    needsYou: choicesOf(results, unexpected, g.conflicts),
    diagrams: diagramsOf(g, results, unexpected),
  }
}

// Expected and actual pictures for a structural deviation: the decision's drawing of the chosen option, and
// the structural review's drawing of the code that was built there.
function diagramsOf(g, results, unexpected) {
  const out = {}
  const actual = (files) => g.units.filter((u) => arr(u.refs).some((f) => files.some((x) => x === f || globMatch(x, f))))
    .flatMap((u) => arr(u.diagrams)).slice(0, 2)
  for (const r of results.filter((x) => x.mandatory && DEVIATES.has(x.status))) {
    const d = r.source.kind === 'decision' && planDecisions(g.plan).find((x) => x.id === r.source.id)
    const req = g.requirements.find((x) => x.id === r.requirement)
    const expected = d ? arr(d.diagrams).filter((x) => x && txt(x.shows) === txt(req && req.chosen)).slice(0, 2) : []
    const got = r.scope.length ? actual(r.scope) : []
    if (expected.length || got.length) out[r.requirement] = { expected, actual: got }
  }
  for (const u of unexpected) if (u.file) { const got = actual([u.file]); if (got.length) out[u.id] = { expected: [], actual: got } }
  return out
}

// ── Lifecycle ───────────────────────────────────────────────────────────────

// Whether the newest result still holds. A changed design reopens the requirements that changed; changed code
// reopens the requirements whose files it touched. Earlier results are kept as they were.
export function freshness(last, g, repo) {
  if (!last) return { current: false, stale: ['no result recorded yet'], affected: [] }
  const stale = [], affected = new Set()
  if (last.design.revision !== g.revision) {
    stale.push('the approved design changed')
    const before = new Map(last.results.map((r) => [r.requirement, r]))
    for (const r of g.requirements) if (!sameRequirement(before.get(r.id), r)) affected.add(r.id)
    for (const id of before.keys()) if (!g.requirements.some((r) => r.id === id)) affected.add(id)
  }
  if (last.head.tree !== g.head) {
    stale.push('the code changed')
    const files = changesBetween(repo, last.head.tree, g.head).map((c) => c.file)
    for (const r of g.requirements) if (files.some((f) => inScope(r, f))) affected.add(r.id)
  }
  return { current: !stale.length, stale, affected: [...affected].sort() }
}
const sameRequirement = (b, r) => !!b && revOf([b.source, b.scope, b.expected, b.mandatory]) === revOf([r.source, r.scope, expectedOf(r), r.mandatory])

// ── Report ──────────────────────────────────────────────────────────────────

const WORDS = { conforms: 'The build keeps the approved design.', deviates: 'The build departs from the approved design.',
  insufficient: 'There is not enough evidence to say the build keeps the approved design.' }
export const headline = (run) => `${WORDS[run.outcome]} ${run.counts.met}/${run.counts.mandatory} mandatory requirements met; ` +
  `${run.counts.deviations} deviation${run.counts.deviations === 1 ? '' : 's'}, ${run.counts.unverifiable} unverifiable.`

const short = (s) => txt(s).slice(0, 10)
const fence = (g) => '```mermaid\n' + mermaidOf(g) + '\n```'

export function markdownOf(run) {
  const bad = run.results.filter((r) => r.mandatory && !MET.has(r.status))
  const lines = [`## Design conformance: ${run.outcome}`, '', headline(run), '',
    `Design revision \`${short(run.design.revision)}\`, code tree \`${short(run.head.tree)}\`${run.head.commit ? ` on commit \`${short(run.head.commit)}\`` : ''}.`, '']
  if (run.needsYou.length) lines.push('### Needs you', '', ...run.needsYou.map((c) => `- **${c.id}** — ${c.ask}. Default: ${c.default}. Or: ${c.other}.`), '')
  for (const r of bad) {
    lines.push(`### ${r.requirement} — ${r.status}`, '', `- Expected: ${r.expected || '—'}`, ...(r.actual ? [`- Found: ${r.actual}`] : []),
      ...(r.reason ? [`- Why: ${r.reason}`] : []), ...(r.impact ? [`- Impact: ${r.impact}`] : []), ...(r.remediation ? [`- Fix: ${r.remediation}`] : []), '')
    const d = run.diagrams[r.requirement]
    if (d) lines.push(...d.expected.map((g) => `Expected: ${g.title}\n\n${fence(g)}\n`), ...d.actual.map((g) => `Built: ${g.title}\n\n${fence(g)}\n`))
    if (arr(r.evidence).length) lines.push('<details><summary>Evidence</summary>', '', ...r.evidence.map((e) => `- ${e}`), '', '</details>', '')
  }
  for (const u of run.unexpected) lines.push(`### Not in the design: ${u.what}`, '', `${u.ref ? `\`${u.ref}\`. ` : ''}${arr(u.reasons).join('; ')}.${u.why ? ` ${u.why}` : ''}`, '')
  const ex = run.results.filter((r) => r.status === 'approved exception')
  if (ex.length) lines.push('### Approved exceptions', '', ...ex.map((r) => `- ${r.requirement}${r.exception ? ` — approved by ${r.exception.approver}, until ${r.exception.expires}` : ''}`), '')
  const advisory = run.results.filter((r) => !r.mandatory && !MET.has(r.status))
  if (advisory.length) lines.push('### Advice (does not block)', '', ...advisory.map((r) => `- ${r.requirement}: ${r.status}${r.reason ? ` — ${r.reason}` : ''}`), '')
  if (run.gaps.length) lines.push('### What this check could not see', '', ...run.gaps.map((g) => `- ${g}`), '')
  return lines.join('\n') + '\n'
}

const TONE = { satisfied: 'ok', 'permitted variation': 'ok', 'approved exception': 'ok', 'not applicable': '', unverifiable: 'warn' }
const CSS = `.item { display: grid; gap: 10px; } .item > p { max-width: 72ch; }`
const CLIENT = `(function () {
  const done = function (final) { return { schema: 'conformance-review/1', minutes: review.minutes(),
    missed: document.getElementById('missed').value.split('\\n').map(function (s) { return s.trim() }).filter(Boolean) } }
  document.getElementById('final').addEventListener('click', function () { review.send(done(true), true) })
  document.getElementById('copy').addEventListener('click', function () { review.copy(done(true)) })
})()`

export function renderPage(run, { standalone = false } = {}) {
  const item = (r) => {
    const d = run.diagrams[r.requirement] || { expected: [], actual: [] }
    return `<section class="card item"><h2>${esc(r.requirement)} ${tag(r.status, DEVIATES.has(r.status) ? 'bad' : TONE[r.status] || '')}${r.mandatory ? '' : ` ${tag('advice')}`}</h2>` +
      `<dl><dt>Expected</dt><dd>${esc(r.expected || '—')}</dd>${r.actual ? `<dt>Found</dt><dd>${esc(r.actual)}</dd>` : ''}` +
      `${r.reason ? `<dt>Why</dt><dd>${esc(r.reason)}</dd>` : ''}${r.impact ? `<dt>Impact</dt><dd>${esc(r.impact)}</dd>` : ''}` +
      `${r.remediation ? `<dt>Fix</dt><dd>${esc(r.remediation)}</dd>` : ''}<dt>Source</dt><dd>${esc(r.source.kind)} ${esc(r.source.id)}</dd></dl>` +
      d.expected.map((g) => diagramHtml({ ...g, title: `Expected: ${txt(g.title)}` })).join('') +
      d.actual.map((g) => diagramHtml({ ...g, title: `Built: ${txt(g.title)}` })).join('') +
      (arr(r.evidence).length ? `<details><summary>Evidence (${r.evidence.length})</summary><ul>${r.evidence.map((e) => `<li><code>${esc(e)}</code></li>`).join('')}</ul></details>` : '') +
      `</section>`
  }
  const shown = run.results.filter((r) => !MET.has(r.status) || r.status === 'approved exception')
  const met = run.results.filter((r) => MET.has(r.status) && r.status !== 'approved exception')
  const body = `<header><h1>Design conformance</h1><p class="lede">${esc(headline(run))}</p>
<ul class="counts"><li class="${run.outcome === 'conforms' ? 'ok' : 'bad'}">${esc(run.outcome)}</li><li>Design <code>${esc(short(run.design.revision))}</code></li><li>Code <code>${esc(short(run.head.tree))}</code></li>
<li class="${run.counts.deviations ? 'bad' : 'ok'}"><b>${run.counts.deviations}</b> deviations</li><li class="${run.counts.unverifiable ? 'warn' : 'ok'}"><b>${run.counts.unverifiable}</b> unverifiable</li></ul></header>
${run.needsYou.length ? `<section class="overview"><h2>Needs you</h2><ol>${run.needsYou.map((c) => `<li><b>${esc(c.id)}</b> — ${esc(c.ask)}. <span class="muted">Default: ${esc(c.default)}. Or: ${esc(c.other)}.</span></li>`).join('')}</ol></section>` : ''}
${run.unexpected.map((u) => `<section class="card item"><h2>Not in the design ${tag('needs approval', 'bad')}</h2><p>${esc(u.what)}${u.ref ? ` — <code>${esc(u.ref)}</code>` : ''}</p><p class="muted">${esc(arr(u.reasons).join('; '))}${u.why ? `. ${esc(u.why)}` : ''}</p>` +
  ((run.diagrams[u.id] || { actual: [] }).actual.map((g) => diagramHtml({ ...g, title: `Built: ${txt(g.title)}` })).join('')) + `</section>`).join('\n')}
${shown.map(item).join('\n')}
${met.length ? `<details class="card"><summary>${met.length} requirement${met.length === 1 ? '' : 's'} met</summary><ul>${met.map((r) => `<li>${esc(r.requirement)} ${tag(r.status, TONE[r.status] || '')} — ${esc(r.expected)}</li>`).join('')}</ul></details>` : ''}
${run.gaps.length ? `<section class="warnbox"><h2>What this check could not see</h2><ul>${run.gaps.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></section>` : ''}
<label class="lbl">Deviations this check missed, one per line<textarea id="missed" name="missed" rows="3"></textarea></label>
${sendBar('', '<button class="btn" id="copy" type="button">Copy</button><button class="btn primary" id="final" type="button">Done reviewing</button>')}`
  return pageHtml({ title: 'Design Conformance', css: CSS, body, data: { outcome: run.outcome }, client: CLIENT }, { standalone })
}

// ── Command line ────────────────────────────────────────────────────────────

const readJson = (file, what) => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch (e) { throw new UsageError(`cannot read ${what} ${file}: ${e.code === 'ENOENT' ? 'not found' : e.message}`) }
}

function parseArgs(argv) {
  const [command, ...rest] = argv
  const opts = { command, repo: '.', since: 'build', standalone: false }
  const valued = new Set(['--repo', '--run-dir', '--since', '--file', '--out', '--by'])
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
  if (!opts.runDir) throw new UsageError(`${command || 'conformance'} needs --run-dir`)
  opts.out = opts.out || path.join(opts.runDir, 'conformance')
  return opts
}

// The evaluator's answers: a file of its own, or the `conformance` field of the build's changes.json, with the
// quality fixes that settled a requirement.
function judgmentsOf(opts) {
  const file = opts.file || path.join(opts.runDir, 'changes.json')
  if (!fs.existsSync(file)) return { judgments: null, remediated: new Set() }
  const doc = readJson(file, 'judgments')
  const judgments = doc.conformance || (doc.results ? doc : null)
  const remediated = new Set(arr(doc.quality && doc.quality.batches).filter((b) => b.status === 'accepted')
    .flatMap((b) => arr(b.resolved)).filter((id) => /^conformance:/.test(id)).map((id) => id.slice('conformance:'.length)))
  return { judgments, remediated }
}

const loadHistory = (out) => (fs.existsSync(path.join(out, OUT_FILE)) ? readJson(path.join(out, OUT_FILE), 'conformance record') : { runs: [], reviews: [] })

export async function main(argv) {
  const opts = parseArgs(argv)
  const repo = path.resolve(opts.repo)
  switch (opts.command) {
    case 'prepare': {
      const g = await gather(repo, opts.runDir, opts.since)
      return { code: 0, out: { design: { revision: g.revision, approved: g.approved }, judgedAt: g.head, files: g.files,
        requirements: g.requirements.map(({ schema, ...r }) => r), checks: g.checks, conflicts: g.conflicts,
        unexpected: g.unexpected.map(({ file, ...u }) => u), gaps: g.gaps } }
    }
    case 'record': {
      const g = await gather(repo, opts.runDir, opts.since)
      const { judgments, remediated } = judgmentsOf(opts)
      let changedAfter = []
      if (judgments && txt(judgments.judgedAt) && judgments.judgedAt !== g.head) {
        try { changedAfter = changesBetween(repo, judgments.judgedAt, g.head).map((c) => c.file) } catch { changedAfter = g.files }
      }
      const run = recordRun(g, judgments, { remediated, changedAfter })
      const history = loadHistory(opts.out)
      const next = { schema: 'conformance-history/1', runs: [...arr(history.runs), run], reviews: arr(history.reviews) }
      fs.mkdirSync(opts.out, { recursive: true })
      const files = { json: path.join(opts.out, OUT_FILE), page: path.join(opts.out, 'conformance.html'), markdown: path.join(opts.out, 'conformance.md') }
      fs.writeFileSync(files.json, JSON.stringify(next, null, 2) + '\n')
      fs.writeFileSync(files.page, renderPage(run, { standalone: opts.standalone }))
      fs.writeFileSync(files.markdown, markdownOf(run))
      return { code: run.outcome === 'conforms' ? 0 : 1, out: { ...files, outcome: run.outcome, headline: headline(run), counts: run.counts, needsYou: run.needsYou } }
    }
    case 'status': {
      const history = loadHistory(opts.out)
      const last = arr(history.runs)[arr(history.runs).length - 1] || null
      const g = await gather(repo, opts.runDir, opts.since)
      const f = freshness(last, g, repo)
      return { code: last && f.current && last.outcome === 'conforms' ? 0 : 1,
        out: { outcome: last ? last.outcome : null, at: last ? last.at : null, runs: arr(history.runs).length, ...f } }
    }
    case 'feedback': {
      if (!txt(opts.by).trim()) throw new UsageError('feedback needs --by <person>')
      if (!opts.file) throw new UsageError('feedback needs --file <answer.json>')
      const answer = readJson(opts.file, 'answer')
      if (answer.schema !== 'conformance-review/1') throw new UsageError('the answer is not a conformance-review/1 record')
      const history = loadHistory(opts.out)
      if (!arr(history.runs).length) throw new UsageError('no conformance result to review')
      const entry = { by: opts.by, at: new Date().toISOString(), minutes: Number(answer.minutes) || 0, missed: arr(answer.missed).map(txt).filter(Boolean),
        run: history.runs.length - 1 }
      fs.writeFileSync(path.join(opts.out, OUT_FILE), JSON.stringify({ ...history, reviews: [...arr(history.reviews), entry] }, null, 2) + '\n')
      return { code: 0, out: { reviews: arr(history.reviews).length + 1, minutes: entry.minutes, missed: entry.missed.length } }
    }
    default:
      throw new UsageError('usage: conformance.mjs prepare|record|status|feedback (see the header of this file)')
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
    process.stderr.write(`conformance: ${e.message}\n`)
    process.exit(2)
  }
}
