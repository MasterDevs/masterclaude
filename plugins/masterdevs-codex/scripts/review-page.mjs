#!/usr/bin/env node
// One review page per human stop in the feature loop: the design contract, the plan, and each built batch.
//
// The loop used to stop and print long chat text. A reviewer who did not write the work could not find the
// overview, and every comment had to be typed back by hand. This renders the run directory's JSON into one
// self-contained page: overview first, drill-down below, a comment on any item, and one action that sends
// every comment back to the session.
//
//   node review-page.mjs --run-dir <dir> --kind design|plan|changes [--batch <n>] [--out <file>]
//                        [--standalone] [--title <text>]
//
// Every JSON field is untrusted: agents wrote it, and it can quote code or user text. Server-side text is
// HTML-escaped, the embedded data block escapes "<", and the page script builds its nodes with
// textContent only. Attributes never carry data — comment slots point at items by number.
//
// Zero dependencies and no external resources: the page must open from a local file with no network.

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const KINDS = ['design', 'plan', 'changes']
const TITLES = { design: 'Design Review', plan: 'Plan Review', changes: 'Change Review' }
const USAGE = 'usage: node review-page.mjs --run-dir <dir> --kind design|plan|changes [--batch <n>] [--out <file>] [--standalone] [--title <text>]'

// ── sparse-data guards ──────────────────────────────────────────────────────
// Agents omit fields, write null, or put an object where a string belongs. None of that may throw or
// print "[object Object]", so every read goes through one of these.
const arr = (v) => (Array.isArray(v) ? v : [])
const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {})
const txt = (v) => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '')
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const strs = (v) => arr(v).map(txt).filter((s) => s.trim())

const esc = (v) => txt(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])

// ── commentable items ───────────────────────────────────────────────────────
// One pass decides every item's id, and both itemsFor and the renderer read it, so a slot on the page can
// never point at an id the payload does not know. Repeated names get "#2", "#3" in input order, which keeps
// ids unique and the same for the same input.
function collect(kind, data) {
  const d = obj(data)
  const items = []
  const seen = new Map()
  const add = (base, label) => {
    const n = (seen.get(base) || 0) + 1
    seen.set(base, n)
    const id = n === 1 ? base : `${base}#${n}`
    items.push({ id, label })
    return id
  }
  const refs = { sections: [], assumptions: [], steps: [], changes: [], findings: [], testFiles: new Map(), tests: [] }
  add('overview', 'Overview')

  if (kind === 'design') {
    arr(obj(d.design).sections).forEach((raw) => {
      const s = obj(raw)
      const name = txt(s.name) || 'unnamed'
      refs.sections.push(add(`section:${txt(s.kind) || 'other'}:${name}`, `${kindHeading(s.kind)} · ${name}`))
    })
    if (arr(obj(d.design).patterns).length) refs.patterns = add('patterns', 'Patterns that apply')
  }

  if (kind === 'plan') {
    assumptionsOf(d).forEach((a, i) => refs.assumptions.push(add(`assumption:${i + 1}`, `Assumption ${i + 1} · ${txt(a.question) || 'untitled'}`)))
    arr(obj(d.plan).steps).forEach((raw, i) => refs.steps.push(add(`step:${i + 1}`, `Step ${i + 1} · ${txt(obj(raw).title) || 'untitled'}`)))
  }

  if (kind === 'changes') {
    const c = obj(d.changes)
    arr(c.unresolvedBlocking).forEach((raw, i) => refs.findings.push(add(`finding:${i + 1}`, `Finding ${i + 1} · ${txt(obj(raw).summary) || 'unresolved'}`)))
    arr(c.changes).forEach((raw, i) => refs.changes.push(add(`change:${i + 1}`, `Change ${i + 1} · ${txt(obj(raw).purpose) || 'untitled'}`)))
    for (const [file, tests] of testGroups(c)) {
      refs.testFiles.set(file, add(`testfile:${file}`, `Tests in ${file}`))
      for (const { t, i } of tests) refs.tests[i] = add(`test:${file}::${txt(t.name)}`, `Test · ${txt(t.name) || 'unnamed'}`)
    }
  }

  refs.general = add('general', 'General comment')
  return { items, refs }
}

export function itemsFor(kind, data) {
  return collect(kind, data).items.map(({ id, label }) => ({ id, label }))
}

// Explicit gate assumptions win; without them, the non-blocking open questions are the assumptions the plan
// was written on (the blocking ones stopped the run before a plan existed).
function assumptionsOf(d) {
  const fromGate = arr(obj(d.gate).assumptions).map(obj)
  if (fromGate.length) return fromGate
  return arr(obj(d.requirements).openQuestions).map(obj).filter((q) => q.blocksPlan !== true)
}

// Tests keyed by file in first-seen order; the index ties each one back to its checkbox.
function testGroups(c) {
  const groups = new Map()
  arr(c.tests).forEach((raw, i) => {
    const t = obj(raw)
    const file = txt(t.file) || '(no file)'
    if (!groups.has(file)) groups.set(file, [])
    groups.get(file).push({ t, i })
  })
  return groups
}
const testKey = (t) => `${txt(obj(t).file) || '(no file)'}::${txt(obj(t).name)}`

// ── the comments payload ────────────────────────────────────────────────────
// Self-contained on purpose: the page embeds this exact source with toString(), so the tests and the browser
// run the same code. No imports, no closures, no helpers from this module.
export function buildPayload(state, meta) {
  const s = state && typeof state === 'object' ? state : {}
  const m = meta && typeof meta === 'object' ? meta : {}
  const verdict = ['approve', 'changes', 'reject'].indexOf(s.verdict) >= 0 ? s.verdict : 'approve'
  const notes = s.comments && typeof s.comments === 'object' ? s.comments : {}
  const items = Array.isArray(m.items) ? m.items : []
  const comments = []
  for (let i = 0; i < items.length; i++) {
    const it = items[i] || {}
    const c = notes[it.id]
    if (!c || typeof c !== 'object') continue
    const text = typeof c.text === 'string' ? c.text.trim() : ''
    const stop = c.stop === true
    // A ticked "stop" with no words is still an instruction, so it is not dropped as empty.
    if (!text && !stop) continue
    comments.push({ id: String(it.id), label: String(it.label || it.id), text: text, stop: stop })
  }
  const excluded = []
  const raw = Array.isArray(s.excluded) ? s.excluded : []
  for (let i = 0; i < raw.length; i++) {
    if (typeof raw[i] === 'string' && excluded.indexOf(raw[i]) < 0) excluded.push(raw[i])
  }
  return {
    kind: typeof m.kind === 'string' ? m.kind : '',
    runDir: typeof m.runDir === 'string' ? m.runDir : '',
    batch: typeof m.batch === 'number' && isFinite(m.batch) ? m.batch : null,
    sentAt: typeof m.sentAt === 'string' ? m.sentAt : new Date().toISOString(),
    verdict: verdict,
    comments: comments,
    excludedTests: excluded,
  }
}

// ── small HTML builders (all text goes through esc) ─────────────────────────
const slot = (ctx, id) => (id ? `<div class="cmt" data-ci="${ctx.index.get(id)}"></div>` : '')
const para = (v, cls = '') => (txt(v).trim() ? `<p${cls ? ` class="${cls}"` : ''}>${esc(v)}</p>` : '')
const field = (label, v) => (txt(v).trim() ? `<p class="f"><span class="k">${esc(label)}</span> ${esc(v)}</p>` : '')
const ul = (list) => (list.length ? `<ul>${list.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : '')
const fieldList = (label, list) => (strs(list).length ? `<div class="f"><span class="k">${esc(label)}</span>${ul(strs(list))}</div>` : '')
const pre = (v) => `<pre>${esc(v)}</pre>`
const none = (msg) => `<p class="muted">${esc(msg)}</p>`
function table(head, rows) {
  if (!rows.length) return ''
  const th = head.map((h) => `<th>${esc(h)}</th>`).join('')
  // Cells arrive as escaped HTML from the caller, so badges can sit in a cell.
  const tr = rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')
  return `<div class="tw"><table><thead><tr>${th}</tr></thead><tbody>${tr}</tbody></table></div>`
}
const badge = (label, tone) => `<span class="badge ${tone}">${esc(label)}</span>`
const block = (title, body, extra = '') => (body ? `<div class="blk${extra}"><h3>${esc(title)}</h3>${body}</div>` : '')
const fmtNum = (n) => (num(n) === null ? '' : num(n).toLocaleString('en-US'))

// ── design ──────────────────────────────────────────────────────────────────
const DESIGN_KINDS = [
  ['data-model', 'Data model'], ['api', 'APIs'], ['payload', 'Network payloads'], ['query', 'Queries'],
  ['algorithm', 'Algorithms'], ['flow', 'Flows'], ['dependency', 'Dependencies'], ['ui-hook', 'UI hooks'],
  ['ui-component', 'UI components'],
]
const KIND_HEADINGS = new Map(DESIGN_KINDS)
function kindHeading(k) { return KIND_HEADINGS.get(txt(k)) || 'Other' }
const CHANGE_TONES = { new: 'ok', changed: 'warn', removed: 'bad' }

function designPage(d, ctx) {
  const design = obj(d.design)
  const sections = arr(design.sections).map(obj)
  const quality = obj(design.quality)

  const counts = []
  for (const [k, heading] of [...DESIGN_KINDS, ['', 'Other']]) {
    const n = sections.filter((s) => (k ? txt(s.kind) === k : !KIND_HEADINGS.has(txt(s.kind)))).length
    if (n) counts.push([esc(heading), esc(n)])
  }
  const qualityRows = ['performance', 'scale', 'security'].map((q) => {
    const list = strs(quality[q])
    return [esc(q[0].toUpperCase() + q.slice(1)), list.length ? ul(list) : '<span class="muted">defaults hold</span>']
  })
  const growth = arr(design.growth).map(obj).map((g) => [esc(g.workflow), esc(g.driver), esc(g.growth), esc(g.evidence)])
  const failures = arr(design.failureModes).map(obj).map((f) => [esc(f.case), esc(f.behavior)])

  const overview = [
    para(design.summary, 'lede') || none('No summary was written.'),
    block('What the contract covers', table(['Kind', 'Items'], counts) || none('No sections.')),
    block('Quality: deviations from the defaults', table(['Area', 'Deviation'], qualityRows)),
    block('How time grows', table(['Workflow', 'What drives it', 'How time grows', 'Evidence'], growth)),
    block('Failure modes', table(['Case', 'Behavior'], failures)),
  ].join('')

  const groups = []
  for (const [k, heading] of [...DESIGN_KINDS, ['', 'Other']]) {
    const inKind = sections.map((s, i) => ({ s, i })).filter(({ s }) => (k ? txt(s.kind) === k : !KIND_HEADINGS.has(txt(s.kind))))
    if (!inKind.length) continue
    groups.push(`<section class="grp"><h2>${esc(heading)} <span class="count">${inKind.length}</span></h2>${inKind.map(({ s, i }) => designItem(s, ctx.refs.sections[i], ctx)).join('')}</section>`)
  }
  const patterns = arr(design.patterns).map(obj)
  if (patterns.length) {
    groups.push(`<section class="grp"><h2>Patterns that apply</h2><div class="item">${table(['Pattern', 'Applies to'], patterns.map((p) => [esc(p.pattern), esc(p.appliesTo)]))}${slot(ctx, ctx.refs.patterns)}</div></section>`)
  }
  return { overview, body: groups.join('') }
}

function designItem(s, id, ctx) {
  const change = txt(s.change)
  const sides = [['Before', txt(s.before)], ['After', txt(s.after)]].filter(([, t]) => t.trim())
  const ba = sides.length
    ? `<div class="ba${sides.length === 1 ? ' one' : ''}">${sides.map(([l, t]) => `<div><div class="k">${l}</div>${pre(t)}</div>`).join('')}</div>`
    : ''
  const states = arr(s.states).map(obj)
  const statesHtml = states.length
    ? `<details><summary>States (${states.length})</summary>${states.map((st) => `<div class="state"><div class="k">${esc(txt(st.name) || 'state')}</div>${txt(st.sketch).trim() ? pre(st.sketch) : ''}</div>`).join('')}</details>`
    : ''
  return `<article class="item"><div class="ih"><h3>${esc(txt(s.name) || 'unnamed')}</h3>${CHANGE_TONES[change] ? badge(change, CHANGE_TONES[change]) : ''}</div>${ba}${para(s.notes)}${fieldList('Calls', s.uses)}${statesHtml}${field('Growth', s.growth)}${slot(ctx, id)}</article>`
}

// ── plan ────────────────────────────────────────────────────────────────────
const VERDICT_TONES = { verified: 'ok', refuted: 'bad', unverifiable: 'warn' }
const NEED_TONES = { ready: 'ok', prepare: 'warn', missing: 'bad' }

function planPage(d, ctx) {
  const req = obj(d.requirements)
  const plan = obj(d.plan)
  const gate = obj(d.gate)
  const steps = arr(plan.steps).map(obj)
  const batches = arr(plan.batches).map(obj)

  const criteria = arr(req.successCriteria).map(obj).map((c) => [esc(c.name), esc(c.kind), esc(c.check)])

  const assumptions = assumptionsOf(d)
  const assumptionHtml = assumptions.length
    ? `<p class="muted">The plan is written on these answers. A comment on one changes it.</p>${assumptions.map((a, i) => `<div class="item"><p class="q">${esc(txt(a.question) || 'untitled')}</p>${field('Recommended', a.recommended)}${field('Why', a.why)}${slot(ctx, ctx.refs.assumptions[i])}</div>`).join('')}`
    : ''

  const vm = obj(req.verifyMethod)
  const live = obj(gate.liveCheck)
  const mode = txt(live.mode) || txt(vm.liveCheck)
  const needs = (arr(live.needs).length ? arr(live.needs) : arr(vm.needs)).map(obj)
  const liveHtml = mode || needs.length
    ? `${field('Mode', mode || 'not stated')}${table(['Need', 'Kind', 'Status', 'How'], needs.map((n) => [esc(n.what), esc(n.kind), NEED_TONES[txt(n.status)] ? badge(n.status, NEED_TONES[txt(n.status)]) : esc(n.status), esc(n.how)]))}`
    : ''

  const claims = arr(gate.claimChecks).map(obj)
  const verified = claims.filter((c) => txt(c.verdict) === 'verified').length
  const doubtful = claims.filter((c) => ['refuted', 'unverifiable'].includes(txt(c.verdict)))
  const claimHtml = claims.length
    ? `<p>${esc(`${verified} of ${claims.length} verified.`)}</p>${table(['Claim', 'Verdict', 'Evidence'], doubtful.map((c) => [esc(c.claim), badge(c.verdict, VERDICT_TONES[txt(c.verdict)]), esc(c.evidence)]))}`
    : ''

  const issues = arr(gate.criteriaIssues).map(obj).map((x) => [esc(strs(x.criteria).join(', ')), esc(x.problem), esc(x.soWhat), esc(x.evidence)])
  const diffs = arr(gate.contractDifferences).map(obj).map((x) => [esc(x.item), esc(x.contract), esc(x.plan), esc(x.soWhat)])

  const size = obj(gate.planSize)
  const chars = num(size.chars)
  const budget = num(size.budget)
  const over = size.over === true || (chars !== null && budget !== null && chars > budget)
  const sizeHtml = chars !== null
    ? `<p>${esc(`${fmtNum(chars)} characters${budget !== null ? ` of a ${fmtNum(budget)} budget` : ''}`)} ${over ? badge('over budget', 'bad') : ''}</p>`
    : ''

  const timing = arr(gate.timing).map(obj).sort((a, b) => (num(b.minutes) ?? -1) - (num(a.minutes) ?? -1))
  const timingRows = timing.map((t) => [esc(t.label), esc(num(t.minutes) === null ? '' : num(t.minutes).toFixed(1)), esc(num(t.outputChars) === null ? '' : `${fmtNum(t.outputChars)} chars`)])

  const batchRows = batches.map((b) => [esc(b.title), esc(arr(b.steps).map(txt).filter(Boolean).join(', ')), esc(b.why)])

  const design = obj(d.design)
  const digest = []
  if (d.design && typeof d.design === 'object') {
    const sections = arr(design.sections).map(obj)
    for (const [k, heading] of DESIGN_KINDS) {
      const names = sections.filter((s) => txt(s.kind) === k).map((s) => txt(s.name) || 'unnamed')
      if (names.length) digest.push([esc(heading), esc(names.length), esc(names.join(', '))])
    }
  }

  const overview = [
    block('What to build', para(req.requirements) || none('No requirements text was recorded.')),
    block('Plan summary', para(plan.summary) || none('No plan summary was written.')),
    block('Success criteria', table(['Criterion', 'Kind', 'How it is proven'], criteria)),
    block('Assumptions', assumptionHtml),
    block('Live check', liveHtml),
    block('Claim checks', claimHtml),
    block('Criteria issues', table(['Criteria', 'Problem', 'Consequence', 'Evidence'], issues)),
    block('Differences from the design contract', table(['Item', 'Contract says', 'Plan says', 'Consequence'], diffs)),
    block('Plan size', sizeHtml),
    block('Where the planning time went', table(['Part', 'Minutes', 'Output size'], timingRows)),
    block('Batches', table(['Batch', 'Steps', 'Why'], batchRows)),
    block('Design contract digest', table(['Kind', 'Count', 'Names'], digest)),
  ].join('')

  const testPlan = steps.map((s, i) => {
    const tests = arr(s.tests).map(obj)
    if (!tests.length) return ''
    return `<div class="blk"><h3>${esc(`Step ${i + 1} · ${txt(s.title) || 'untitled'}`)}</h3>${table(['Test', 'What it protects'], tests.map((t) => [esc(t.name), esc(t.protects)]))}</div>`
  }).join('')

  const stepHtml = (i) => {
    const s = steps[i]
    const tests = arr(s.tests).map(obj)
    return `<details class="step"><summary>${esc(`Step ${i + 1} · ${txt(s.title) || 'untitled'}`)}</summary><div class="sd">${field('Intent', s.intent)}${fieldList('Files', s.files)}${fieldList('Guidance', s.guidance)}${fieldList('Reuse', s.reuse)}${fieldList('Acceptance', s.acceptance)}${tests.length ? `<div class="f"><span class="k">Tests</span>${ul(tests.map((t) => `${txt(t.name)}${txt(t.protects) ? ` — ${txt(t.protects)}` : ''}`))}</div>` : ''}</div>${slot(ctx, ctx.refs.steps[i])}</details>`
  }
  let stepsBody = ''
  if (batches.length >= 2) {
    // A step listed in two batches shows once, under the first; a step in no batch is still shown.
    const placed = new Set()
    const parts = batches.map((b, bi) => {
      const mine = []
      for (const n of arr(b.steps).map(num)) {
        if (n === null || !Number.isInteger(n) || n < 1 || n > steps.length || placed.has(n - 1)) continue
        placed.add(n - 1)
        mine.push(n)
      }
      return `<div class="batch-group"><h3>${esc(`Batch ${bi + 1} · ${txt(b.title) || 'untitled'}`)}</h3>${para(b.why, 'muted')}${mine.map((n) => stepHtml(n - 1)).join('') || none('No steps.')}</div>`
    })
    const rest = steps.map((_, i) => i).filter((i) => !placed.has(i))
    if (rest.length) parts.push(`<div class="batch-group"><h3>Not in a batch</h3>${rest.map(stepHtml).join('')}</div>`)
    stepsBody = parts.join('')
  } else {
    stepsBody = steps.map((_, i) => stepHtml(i)).join('')
  }

  const body = [
    `<section class="grp"><h2>Test plan</h2>${testPlan || none('No tests are planned.')}</section>`,
    `<section class="grp"><h2>Steps <span class="count">${steps.length}</span></h2>${stepsBody || none('The plan has no steps.')}</section>`,
  ].join('')
  return { overview, body }
}

// ── changes ─────────────────────────────────────────────────────────────────
const OUTCOMES = {
  passed: ['Built and proven', 'ok'],
  'not-proven': ['Built; tests pass; NOT proven by a live check', 'warn'],
  'needs-attention': ['Built, but needs your attention', 'warn'],
  blocked: ['Blocked: the batch could not be finished', 'bad'],
  error: ['Stopped with an error', 'bad'],
}
const VALUE_TONES = { high: 'ok', medium: 'warn', low: 'bad' }

// The diff command is copied into a shell, so a file name with spaces or quotes must stay one argument.
const shq = (s) => (/^[\w./@:+=,-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`)

function changesPage(d, ctx) {
  const c = obj(d.changes)
  const planSteps = arr(obj(d.plan).steps).map(obj)
  const hasPlan = Boolean(d.plan && typeof d.plan === 'object')
  const changes = arr(c.changes).map(obj)
  const [outcomeText, tone] = OUTCOMES[txt(c.outcome)] || ['Outcome not recorded', 'warn']

  const results = arr(c.results).map(obj).map((r) => [esc(r.name), r.passed === true ? badge('passed', 'ok') : r.passed === false ? badge('failed', 'bad') : badge('unknown', 'warn'), esc(r.detail)])
  const commit = obj(c.commit)
  const commitHtml = txt(commit.sha) || txt(commit.message) ? `<p><code>${esc(txt(commit.sha).slice(0, 12))}</code> ${esc(commit.message)}</p>` : ''
  const env = arr(c.environmentIssues).map(obj).map((e) => [esc(e.problem), esc(e.evidence)])
  const findings = arr(c.unresolvedBlocking).map(obj)
  const findingHtml = findings.map((f, i) => {
    const where = txt(f.file) ? `${txt(f.file)}${num(f.line) ? `:${num(f.line)}` : ''}` : ''
    return `<div class="item"><div class="ih"><h3>${esc(txt(f.summary) || 'Unresolved finding')}</h3>${txt(f.severity) ? badge(f.severity, 'bad') : ''}</div>${field('Consequence', f.soWhat)}${where ? `<p class="f"><span class="k">Where</span> <code>${esc(where)}</code></p>` : ''}${field('Suggested fix', f.fix)}${slot(ctx, ctx.refs.findings[i])}</div>`
  }).join('')

  const overview = [
    `<p class="outcome">${badge(outcomeText, tone)}</p>`,
    batchLine(c, ctx.batch) ? para(batchLine(c, ctx.batch)) : '',
    block('Success criteria', table(['Criterion', 'Result', 'Detail'], results)),
    block('Commit', commitHtml),
    block('Environment issues', table(['Problem', 'Evidence'], env)),
    block('Unresolved findings', findingHtml),
  ].join('')

  const stepLabel = (ch) => {
    const n = num(ch.step)
    if (n === null) return ''
    if (n === 0) return 'not in the plan'
    const title = hasPlan ? txt(obj(planSteps[n - 1]).title) : ''
    return title ? `Step ${n} · ${title}` : `Step ${n}`
  }
  const base = txt(c.base).trim()
  const diffCmd = (files) => (files.length ? `git diff ${base ? `${shq(base)} ` : ''}-- ${files.map(shq).join(' ')}` : '')

  const deviations = changes.map((ch, i) => ({ ch, i })).filter(({ ch }) => txt(ch.deviation).trim())
  const devHtml = deviations.length
    ? `<section class="grp" id="deviations"><h2>Deviations from the plan <span class="count">${deviations.length}</span></h2>${deviations.map(({ ch, i }) => `<div class="item dev"><h3>${esc(`Change ${i + 1} · ${txt(ch.purpose) || 'untitled'}`)}</h3>${field('Deviation', ch.deviation)}${field('Plan step', stepLabel(ch))}<p><a href="#change-${i + 1}">See the change</a></p></div>`).join('')}</section>`
    : ''

  const byPurpose = new Map()
  changes.forEach((ch, i) => {
    const p = txt(ch.purpose).trim() || 'Other changes'
    if (!byPurpose.has(p)) byPurpose.set(p, [])
    byPurpose.get(p).push(i)
  })
  const groupsHtml = [...byPurpose].map(([purpose, idx]) => `<div class="blk"><h3>${esc(purpose)}</h3>${idx.map((i) => {
    const ch = changes[i]
    const files = strs(ch.files)
    const cmd = diffCmd(files)
    return `<article class="item" id="change-${i + 1}"><div class="ih"><span class="k">${esc(`Change ${i + 1}`)}</span>${txt(ch.deviation).trim() ? badge('deviates from plan', 'warn') : ''}</div>${field('Why', ch.why)}${field('Plan step', stepLabel(ch))}${fieldList('Files', files)}${cmd ? `<div class="cmd"><code>${esc(cmd)}</code><button type="button" class="linkbtn copycmd">Copy</button></div>` : ''}${slot(ctx, ctx.refs.changes[i])}</article>`
  }).join('')}</div>`).join('')

  const tests = arr(c.tests).map(obj)
  const testHtml = [...testGroups(c)].map(([file, list]) => `<div class="blk tfile"><h3><code>${esc(file)}</code></h3>${slot(ctx, ctx.refs.testFiles.get(file))}${list.map(({ t, i }) => {
    const value = txt(t.value)
    return `<div class="test${value === 'low' ? ' low' : ''}"><label class="keep"><input type="checkbox" data-ti="${i}" checked> <span>${esc(txt(t.name) || 'unnamed')}</span></label>${value === 'low' ? badge('low value — consider removing', 'bad') : ''}${field('Protects', t.protects)}${value ? `<p class="f"><span class="k">Usefulness</span> ${VALUE_TONES[value] ? badge(value, VALUE_TONES[value]) : esc(value)} <span class="muted">agent estimate</span></p>` : ''}${field('Why', t.valueWhy)}${slot(ctx, ctx.refs.tests[i])}</div>`
  }).join('')}</div>`).join('')

  const hy = obj(c.hygiene)
  const hygieneHtml = [fieldList('Ran', hy.ran), fieldList('Fixed', hy.fixed), fieldList('Remaining', hy.remaining)].join('')

  const body = [
    devHtml,
    `<section class="grp"><h2>Changes by purpose <span class="count">${changes.length}</span></h2>${groupsHtml || none('No changes were recorded.')}</section>`,
    `<section class="grp"><h2>Test map <span class="count">${tests.length}</span></h2>${tests.length ? `<p class="muted">Unchecked tests are sent back as excluded.</p>${testHtml}` : none('No tests were recorded.')}</section>`,
    `<section class="grp"><h2>Hygiene</h2>${hygieneHtml || none('No hygiene run was recorded.')}</section>`,
  ].join('')
  return { overview, body }
}

function batchLine(c, batch) {
  const b = obj(obj(c).batch)
  const k = num(b.index) ?? batch
  const n = num(b.count)
  if (k === null || k === undefined) return ''
  return `Batch ${k}${n !== null ? ` of ${n}` : ''}${txt(b.title) ? ` · ${txt(b.title)}` : ''}`
}

// ── page ────────────────────────────────────────────────────────────────────
const CSS = `
:root {
  --bg: #f6f7f8; --surface: #ffffff; --fg: #1a2023; --muted: #5a666b; --line: #d7dde0;
  --accent: #1d5fa8; --accent-soft: #e2ecf7; --on-accent: #ffffff;
  --ok: #1d6b3a; --ok-soft: #dff1e5; --warn: #8a4b08; --warn-soft: #f6e8d2; --bad: #a3271f; --bad-soft: #f8e0dd;
  --code-bg: #eef1f3;
  --font-body: system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  --font-mono: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    --bg: #111518; --surface: #1a2024; --fg: #e5eaec; --muted: #9aa8ad; --line: #2e383d;
    --accent: #7db3ec; --accent-soft: #1b2c3f; --on-accent: #0d1720;
    --ok: #79d39a; --ok-soft: #173225; --warn: #e9b56a; --warn-soft: #3a2c14; --bad: #f08a80; --bad-soft: #3d1c19;
    --code-bg: #232b30; color-scheme: dark;
  }
}
:root[data-theme="dark"] {
  --bg: #111518; --surface: #1a2024; --fg: #e5eaec; --muted: #9aa8ad; --line: #2e383d;
  --accent: #7db3ec; --accent-soft: #1b2c3f; --on-accent: #0d1720;
  --ok: #79d39a; --ok-soft: #173225; --warn: #e9b56a; --warn-soft: #3a2c14; --bad: #f08a80; --bad-soft: #3d1c19;
  --code-bg: #232b30; color-scheme: dark;
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--fg); font-family: var(--font-body); font-size: 16px; line-height: 1.5; overflow-wrap: anywhere; }
h1, h2, h3 { margin: 0; line-height: 1.25; }
h1 { font-size: 1.8rem; } h2 { font-size: 1.25rem; } h3 { font-size: 1rem; }
p { margin: 0; }
ul { margin: 4px 0 0; padding-left: 1.2rem; }
code, pre { font-family: var(--font-mono); font-size: 0.86rem; }
code { background: var(--code-bg); padding: 1px 5px; border-radius: 4px; }
pre { margin: 0; background: var(--code-bg); padding: 10px 12px; border-radius: 8px; overflow-x: auto; max-width: 100%; white-space: pre; overflow-wrap: normal; }
a { color: var(--accent); }
.bar { position: sticky; top: 0; z-index: 5; background: var(--surface); border-bottom: 1px solid var(--line); }
.bar-in, .page { max-width: 1000px; margin: 0 auto; padding-left: 16px; padding-right: 16px; }
.bar-in { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 16px; padding-top: 10px; padding-bottom: 10px; }
.bar-count { font-weight: 600; font-variant-numeric: tabular-nums; }
.verdicts { display: flex; flex-wrap: wrap; gap: 4px 12px; border: 0; margin: 0; padding: 0; }
.verdicts label { font-size: 0.92rem; cursor: pointer; }
.actions { display: flex; flex-wrap: wrap; gap: 8px; margin-left: auto; }
.btn { font: inherit; font-size: 0.9rem; font-weight: 600; border: 1px solid var(--line); background: var(--surface); color: var(--fg); border-radius: 8px; padding: 6px 12px; cursor: pointer; }
.btn.primary { background: var(--accent); border-color: var(--accent); color: var(--on-accent); }
.btn:disabled { opacity: 0.55; cursor: default; }
.linkbtn { font: inherit; font-size: 0.85rem; font-weight: 600; border: 0; background: none; color: var(--accent); padding: 0; cursor: pointer; text-decoration: underline; text-underline-offset: 2px; }
.btn:focus-visible, .linkbtn:focus-visible, summary:focus-visible, textarea:focus-visible, input:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.status { width: 100%; font-size: 0.9rem; color: var(--muted); }
.status.ok { color: var(--ok); } .status.bad { color: var(--bad); }
.page { padding-top: 28px; padding-bottom: 72px; display: flex; flex-direction: column; gap: 32px; }
header { display: flex; flex-direction: column; gap: 6px; }
.eyebrow { font-size: 0.78rem; letter-spacing: 0.08em; text-transform: uppercase; color: var(--muted); font-weight: 600; }
.meta, .muted { color: var(--muted); }
.lede { font-size: 1.06rem; max-width: 70ch; }
.overview { background: var(--surface); border: 1px solid var(--line); border-radius: 12px; padding: 18px; display: flex; flex-direction: column; gap: 18px; }
.grp { display: flex; flex-direction: column; gap: 12px; }
.count { color: var(--muted); font-weight: 400; font-size: 0.9rem; }
.blk { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.item, .batch-group { background: var(--surface); border: 1px solid var(--line); border-radius: 10px; padding: 14px 16px; display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.batch-group { gap: 10px; }
.item.dev { border-left: 4px solid var(--warn); }
.ih { display: flex; flex-wrap: wrap; align-items: baseline; gap: 6px 10px; }
.k { color: var(--muted); font-size: 0.8rem; font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em; margin-right: 4px; }
.f { font-size: 0.95rem; }
.q { font-weight: 600; }
.badge { display: inline-block; font-size: 0.75rem; font-weight: 600; padding: 1px 8px; border-radius: 999px; }
.badge.ok { background: var(--ok-soft); color: var(--ok); }
.badge.warn { background: var(--warn-soft); color: var(--warn); }
.badge.bad { background: var(--bad-soft); color: var(--bad); }
.outcome .badge { font-size: 1rem; padding: 4px 12px; }
.ba { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
.ba.one { grid-template-columns: minmax(0, 1fr); }
.ba > div, .state { min-width: 0; display: flex; flex-direction: column; gap: 4px; }
details > summary { cursor: pointer; color: var(--accent); font-weight: 600; }
details.step { background: var(--surface); border: 1px solid var(--line); border-radius: 10px; padding: 12px 16px; }
details.step[open] > summary { margin-bottom: 8px; }
.sd { display: flex; flex-direction: column; gap: 8px; margin-bottom: 8px; }
.tw { overflow-x: auto; max-width: 100%; }
table { border-collapse: collapse; width: 100%; font-size: 0.92rem; }
th, td { text-align: left; vertical-align: top; padding: 6px 8px; border-bottom: 1px solid var(--line); }
th { color: var(--muted); font-weight: 600; font-size: 0.82rem; }
td ul { margin: 0; }
.cmd { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; }
.tfile { background: var(--surface); border: 1px solid var(--line); border-radius: 10px; padding: 14px 16px; }
.test { border-top: 1px solid var(--line); padding-top: 8px; display: flex; flex-direction: column; gap: 4px; }
.test.low { border-left: 3px solid var(--bad); padding-left: 10px; }
.test.excluded .keep span { text-decoration: line-through; color: var(--muted); }
.keep { font-weight: 600; cursor: pointer; }
.cmt { display: flex; flex-direction: column; gap: 6px; align-items: flex-start; }
.cmt textarea { width: 100%; max-width: 70ch; font: inherit; font-size: 0.93rem; color: var(--fg); background: var(--bg); border: 1px solid var(--line); border-radius: 8px; padding: 8px 10px; resize: vertical; }
.cbox { width: 100%; display: flex; flex-direction: column; gap: 6px; }
.general { background: var(--surface); border: 1px solid var(--line); border-radius: 12px; padding: 18px; }
@media (max-width: 720px) {
  h1 { font-size: 1.5rem; }
  .ba { grid-template-columns: minmax(0, 1fr); }
  .actions { margin-left: 0; }
}
`

// Runs in the browser. Kept as a real function so `node --check` parses it; it never touches data through
// innerHTML, and works when storage throws or the send capability never resolves.
function clientMain() {
  var D = {}
  try { D = JSON.parse(document.getElementById('review-data').textContent) || {} } catch (e) { D = {} }
  var items = Array.isArray(D.items) ? D.items : []
  var tests = Array.isArray(D.tests) ? D.tests : []
  var state = { verdict: 'approve', comments: {}, excluded: [] }
  var known = {}
  items.forEach(function (it) { known[it.id] = true; state.comments[it.id] = { text: '', stop: false } })

  try {
    var saved = JSON.parse(localStorage.getItem(D.storageKey) || 'null')
    if (saved && typeof saved === 'object') {
      if (['approve', 'changes', 'reject'].indexOf(saved.verdict) >= 0) state.verdict = saved.verdict
      var sc = saved.comments && typeof saved.comments === 'object' ? saved.comments : {}
      Object.keys(sc).forEach(function (id) {
        if (!known[id] || !sc[id]) return
        state.comments[id] = { text: typeof sc[id].text === 'string' ? sc[id].text : '', stop: sc[id].stop === true }
      })
      if (Array.isArray(saved.excluded)) state.excluded = saved.excluded.filter(function (k) { return tests.indexOf(k) >= 0 })
    }
  } catch (e) { /* drafts are a convenience; the page works without them */ }

  var saveTimer = null
  function save() {
    try { localStorage.setItem(D.storageKey, JSON.stringify(state)) } catch (e) { /* storage blocked */ }
  }
  function saveSoon() { clearTimeout(saveTimer); saveTimer = setTimeout(save, 300) }

  function el(tag, cls, text) {
    var e = document.createElement(tag)
    if (cls) e.className = cls
    if (text != null) e.textContent = text
    return e
  }

  var statusEl = document.getElementById('status')
  function setStatus(msg, tone) { statusEl.textContent = msg; statusEl.className = 'status' + (tone ? ' ' + tone : '') }
  function errText(e) { return e && e.message ? String(e.message) : String(e) }

  function count() {
    var n = 0
    Object.keys(state.comments).forEach(function (id) {
      var c = state.comments[id]
      if (c.text.trim() || c.stop) n++
    })
    var t = n + (n === 1 ? ' comment' : ' comments')
    if (state.excluded.length) t += ' · ' + state.excluded.length + ' test' + (state.excluded.length === 1 ? '' : 's') + ' excluded'
    document.getElementById('count').textContent = t
  }

  Array.prototype.forEach.call(document.querySelectorAll('.cmt[data-ci]'), function (slotEl) {
    var it = items[Number(slotEl.getAttribute('data-ci'))]
    if (!it) return
    var c = state.comments[it.id]
    var always = it.id === 'general'
    var btn = el('button', 'linkbtn', 'Comment')
    btn.type = 'button'
    var box = el('div', 'cbox')
    var ta = el('textarea')
    ta.rows = always ? 4 : 3
    ta.value = c.text
    ta.placeholder = always ? 'Anything else for the session' : 'Comment for the session'
    ta.setAttribute('aria-label', 'Comment on ' + it.label)
    ta.addEventListener('input', function () { c.text = ta.value; count(); saveSoon() })
    box.appendChild(ta)
    if (always && D.kind === 'changes') {
      var lab = el('label', 'keep')
      var cb = el('input')
      cb.type = 'checkbox'
      cb.checked = c.stop
      cb.addEventListener('change', function () { c.stop = cb.checked; count(); save() })
      lab.appendChild(cb)
      lab.appendChild(document.createTextNode(' Stop the run now'))
      box.appendChild(lab)
    }
    var open = always || !!c.text
    box.hidden = !open
    btn.hidden = open
    btn.addEventListener('click', function () { box.hidden = false; btn.hidden = true; ta.focus() })
    slotEl.appendChild(btn)
    slotEl.appendChild(box)
  })

  Array.prototype.forEach.call(document.querySelectorAll('input[data-ti]'), function (cb) {
    var key = tests[Number(cb.getAttribute('data-ti'))]
    if (typeof key !== 'string') return
    var row = cb.closest('.test')
    function paint() { if (row) row.classList.toggle('excluded', !cb.checked) }
    cb.checked = state.excluded.indexOf(key) < 0
    paint()
    cb.addEventListener('change', function () {
      state.excluded = state.excluded.filter(function (k) { return k !== key })
      if (!cb.checked) state.excluded.push(key)
      paint(); count(); save()
    })
  })

  Array.prototype.forEach.call(document.querySelectorAll('input[name="verdict"]'), function (r) {
    r.checked = r.value === state.verdict
    r.addEventListener('change', function () { if (r.checked) { state.verdict = r.value; save() } })
  })
  count()

  function payload() {
    return buildPayload(state, { kind: D.kind, runDir: D.runDir, batch: D.batch, items: items })
  }

  function copyText(text, done) {
    function fallback() {
      var ok = false
      try {
        var t = el('textarea')
        t.value = text
        t.setAttribute('readonly', '')
        t.style.position = 'fixed'; t.style.top = '-1000px'; t.style.opacity = '0'
        document.body.appendChild(t)
        t.select()
        ok = document.execCommand('copy')
        document.body.removeChild(t)
      } catch (e) { ok = false }
      done(ok)
    }
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(function () { done(true) }, fallback)
      } else fallback()
    } catch (e) { fallback() }
  }

  document.getElementById('copy').addEventListener('click', function () {
    copyText(JSON.stringify(payload(), null, 2), function (ok) {
      if (ok) setStatus('Copied. Paste it into the session.', 'ok')
      else setStatus('Copy is blocked here. Use Download, then attach the file in the session.', 'bad')
    })
  })

  document.getElementById('download').addEventListener('click', function () {
    try {
      var blob = new Blob([JSON.stringify(payload(), null, 2)], { type: 'application/json' })
      var url = URL.createObjectURL(blob)
      var a = el('a')
      a.href = url
      a.download = 'review-comments.json'
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
      setTimeout(function () { URL.revokeObjectURL(url) }, 1000)
      setStatus('Downloaded review-comments.json.', 'ok')
    } catch (e) { setStatus('Download failed: ' + errText(e), 'bad') }
  })

  Array.prototype.forEach.call(document.querySelectorAll('.copycmd'), function (b) {
    b.addEventListener('click', function () {
      var code = b.parentNode.querySelector('code')
      copyText(code ? code.textContent : '', function (ok) { b.textContent = ok ? 'Copied' : 'Copy blocked' })
    })
  })

  // Send needs the host's shared store. Until it answers, the page is already usable through Copy.
  var sendBtn = document.getElementById('send')
  var hint = document.getElementById('hint')
  var db = null
  function noSend() { sendBtn.hidden = true; hint.hidden = false }
  sendBtn.addEventListener('click', function () {
    if (!db) return
    sendBtn.disabled = true
    setStatus('Sending.')
    try {
      Promise.resolve(db.doc('responses/latest').set(payload())).then(function () {
        setStatus('Sent. Tell the session: sent', 'ok')
      }, function (e) {
        setStatus('Not sent: ' + errText(e) + '. Copy, then paste into the session.', 'bad')
      }).then(function () { sendBtn.disabled = false })
    } catch (e) {
      sendBtn.disabled = false
      setStatus('Not sent: ' + errText(e) + '. Copy, then paste into the session.', 'bad')
    }
  })
  try {
    if (window.claude && typeof window.claude.use === 'function') {
      sendBtn.disabled = true
      Promise.resolve(window.claude.use('db')).then(function (d) {
        db = d || null
        if (db) sendBtn.disabled = false
        else noSend()
      }, function (e) {
        noSend()
        setStatus('Send is not available: ' + errText(e), 'bad')
      })
    } else noSend()
  } catch (e) {
    noSend()
    setStatus('Send is not available: ' + errText(e), 'bad')
  }
}

// JSON inside a script element ends at the first "</script", whatever the JSON means. Escaping every "<"
// (and the two line separators old parsers choke on) keeps hostile strings inert.
const jsonForScript = (v) => JSON.stringify(v)
  .replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026')
  .replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')

export function renderPage({ kind, runDir = '', batch = null, data = {}, standalone = false, title } = {}) {
  if (!KINDS.includes(kind)) throw new Error(`unknown kind: ${kind}`)
  const d = obj(data)
  const b = num(batch)
  const { items, refs } = collect(kind, d)
  const ctx = { refs, index: new Map(items.map((it, i) => [it.id, i])), batch: b }
  const pageTitle = txt(title).trim() || TITLES[kind]
  const dir = txt(runDir)

  const { overview, body } = kind === 'design' ? designPage(d, ctx) : kind === 'plan' ? planPage(d, ctx) : changesPage(d, ctx)
  const metaBits = [`${kind} review`]
  if (dir) metaBits.push(`run ${path.basename(dir)}`)
  const bl = kind === 'changes' ? batchLine(d.changes, b) : b !== null ? `Batch ${b}` : ''
  if (bl) metaBits.push(bl)

  const tests = arr(obj(d.changes).tests).map(testKey)
  const embedded = {
    kind, runDir: dir, batch: b, items: items.map(({ id, label }) => ({ id, label })),
    tests: kind === 'changes' ? tests : [],
    storageKey: `masterdevs-review:${kind}:${dir}:${b ?? ''}`,
  }

  const content = `
<div class="bar"><div class="bar-in">
  <span class="bar-count" id="count" aria-live="polite">0 comments</span>
  <fieldset class="verdicts"><legend class="k">Verdict</legend>
    <label><input type="radio" name="verdict" value="approve" checked> Approve</label>
    <label><input type="radio" name="verdict" value="changes"> Approve with changes</label>
    <label><input type="radio" name="verdict" value="reject"> Reject</label>
  </fieldset>
  <div class="actions">
    <button type="button" class="btn primary" id="send">Send to session</button>
    <button type="button" class="btn" id="copy">Copy</button>
    <button type="button" class="btn" id="download">Download</button>
  </div>
  <span class="muted" id="hint" hidden>Copy, then paste into the session</span>
  <p class="status" id="status" aria-live="polite"></p>
</div></div>
<div class="page">
<header>
  <span class="eyebrow">masterdevs · ${esc(metaBits.join(' · '))}</span>
  <h1>${esc(pageTitle)}</h1>
  <p class="meta">Read the overview first. Add a comment on any item, choose a verdict, then send.</p>
</header>
<section class="overview" aria-label="Overview"><h2>Overview</h2>${overview}${slot(ctx, 'overview')}</section>
${body}
<section class="general"><h2>General comment</h2>${slot(ctx, refs.general)}</section>
</div>
<script type="application/json" id="review-data">${jsonForScript(embedded)}</script>
`
  const script = `<script>\n"use strict";\n${buildPayload.toString()}\n(${clientMain.toString()})();\n</script>`
  const head = `<title>${esc(pageTitle)}</title>\n<style>${CSS}</style>`
  if (!standalone) return `${head}\n${content}${script}\n`
  return `<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n${head}\n</head>\n<body>\n${content}${script}\n</body>\n</html>\n`
}

// ── CLI ─────────────────────────────────────────────────────────────────────
function parseArgs(argv) {
  const o = { standalone: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const val = () => {
      if (i + 1 >= argv.length) throw new Error(`${a} needs a value`)
      return argv[++i]
    }
    if (a === '--run-dir') o.runDir = val()
    else if (a === '--kind') o.kind = val()
    else if (a === '--batch') o.batch = val()
    else if (a === '--out') o.out = val()
    else if (a === '--title') o.title = val()
    else if (a === '--standalone') o.standalone = true
    else throw new Error(`unknown argument ${a}`)
  }
  if (!o.runDir) throw new Error('--run-dir is required')
  if (!KINDS.includes(o.kind)) throw new Error('--kind must be design, plan or changes')
  if (o.batch !== undefined) {
    if (!/^[1-9]\d*$/.test(o.batch)) throw new Error('--batch must be a positive whole number')
    o.batch = Number(o.batch)
  }
  return o
}

// Returns undefined for a file that is not there or not JSON; the caller decides whether that is fatal.
function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return undefined }
}

function main(argv) {
  let o
  try { o = parseArgs(argv) } catch (e) {
    process.stderr.write(`review-page: ${e.message}\n${USAGE}\n`)
    return 2
  }
  const changesFile = o.batch ? `changes-b${o.batch}.json` : 'changes.json'
  const mainFile = { design: 'design.json', plan: 'plan.json', changes: changesFile }[o.kind]
  const files = { requirements: 'requirements.json', design: 'design.json', plan: 'plan.json', gate: 'gate.json', changes: changesFile }
  const data = {}
  for (const [key, name] of Object.entries(files)) {
    const v = readJson(path.join(o.runDir, name))
    if (v !== undefined && v !== null) data[key] = v
  }
  const mainKey = Object.keys(files).find((k) => files[k] === mainFile)
  if (!data[mainKey] || typeof data[mainKey] !== 'object') {
    process.stderr.write(`review-page: ${path.join(o.runDir, mainFile)} is missing or not valid JSON\n`)
    return 2
  }
  const out = o.out || path.join(o.runDir, o.batch ? `review-${o.kind}-b${o.batch}.html` : `review-${o.kind}.html`)
  const html = renderPage({ kind: o.kind, runDir: path.resolve(o.runDir), batch: o.batch ?? null, data, standalone: o.standalone, title: o.title })
  fs.writeFileSync(out, html)
  process.stdout.write(`${JSON.stringify({ out, kind: o.kind, items: itemsFor(o.kind, data).length })}\n`)
  return 0
}

const invoked = (() => {
  try { return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)) } catch { return false }
})()
if (invoked) process.exit(main(process.argv.slice(2)))
