#!/usr/bin/env node
// Structural review: what a change does to the shape of the code — its parts, the links between them, and
// their contracts — grouped into review units by engineering purpose. It complements the Git diff and never
// replaces reading the code: every claim names the base or head source it came from, or says it is inferred.
//
//   node structure.mjs diff --repo <dir> (--base <rev> | --run-dir <dir> --since <label>) [--head <rev>]
//        [--plan plan.json] [--out <dir>] [--standalone] [--source-url <template>]
//   node structure.mjs feedback --out <dir> --file <review.json> --by <person>
//   node structure.mjs check --repo <dir>
//
// The plugin knows no language or framework. The repository's own tools extract the structure: each file
// `.masterdevs/extractors/<id>.json` is
//   { "schema": "extractor/1", "id": "<id>", "command": "<shell>", "covers": ["<glob>"], "links": ["node_modules"] }
// `command` runs inside a clean copy of one revision (base, then head: each is extracted on its own, never
// rebuilt from the diff) and writes JSON to the file `{out}`:
//   { "entities":  [{ "id", "kind", "name", "ref": "path:line", "category"?, "attrs"?, "fingerprint"?, "inferred"? }],
//     "relations": [{ "from", "to", "kind", "ref"?, "attrs"?, "inferred"?, "confidence"? }],
//     "limitations": [{ "ref"?, "construct", "why" }] }
// `{repo}` in the command is the live repository, so the command can use its installed tools; `links` are
// paths symlinked from the live repository into each copy (installed dependencies are not in Git).
// A revision's snapshot is cached under the Git directory, keyed by its tree and the extractor settings.
//
// With no extractor the page still lists every changed file, says nothing about structure, and says so.
// `diff` without `--out` prints the units as JSON (for a reviewer agent); with `--out` it writes
// structure.json (machine-readable), structure.html (the review page) and structure.md (for a pull request).

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { UsageError, git, revOf, treeFingerprint, changesBetween, runCommand, planFiles, globMatch,
  loadConfig, validate, shellQuote, checkpointTree } from './harness.mjs'
import { arr, txt, esc, tag, list, diagramHtml, pageHtml, sendBar } from './page.mjs'

export const EXTRACTORS_REL = path.join('.masterdevs', 'extractors')
export const CATEGORIES = ['architecture', 'data', 'api', 'workflow', 'frontend', 'logic', 'tests']
const CATEGORY_WORDS = { architecture: 'Architecture', data: 'Data', api: 'API', workflow: 'Workflows', frontend: 'Frontend', logic: 'Business logic', tests: 'Tests' }
const CATEGORY_OF = { model: 'data', field: 'data', table: 'data', migration: 'data', index: 'data', constraint: 'data',
  api: 'api', route: 'api', endpoint: 'api', schema: 'api', workflow: 'workflow', activity: 'workflow', signal: 'workflow',
  schedule: 'workflow', component: 'frontend', hook: 'frontend', state: 'frontend', query: 'frontend', page: 'frontend',
  formula: 'logic', rule: 'logic', test: 'tests', fixture: 'tests' }
const TEST_FILE = /(^|\/)(tests?|__tests__|spec|fixtures?)\/|\.(test|spec)\.[^/]+$|(^|\/)test_[^/]+$/
const RISK = ['low', 'medium', 'high']

// Attribute changes that break a caller or stored data, whatever the stack: an element removed from what
// a reader gets, an element added to what a writer must send, or any change to an identity.
const SHRINKS = ['response', 'fields', 'returns', 'outputs', 'columns', 'values']
const GROWS = ['required', 'params']
const FIXED = ['method', 'path', 'type', 'auth', 'status', 'signature', 'table']
const SECURITY = /auth|permission|role|tenant/i

const pathOf = (ref) => txt(ref).replace(/:\d+(?::\d+)?$/, '')
const short = (rev) => txt(rev).slice(0, 10)
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)

// ── Extractors and snapshots ────────────────────────────────────────────────

export function loadExtractors(repo) {
  const dir = path.join(repo, EXTRACTORS_REL)
  if (!fs.existsSync(dir)) return { extractors: [], problems: [] }
  const extractors = [], problems = []
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.json')).sort()) {
    let x
    try { x = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) } catch (e) { problems.push(`${f}: not valid JSON`); continue }
    const bad = validate('extractor', x)
    if (path.basename(f, '.json') !== x.id) bad.push(`${f}: the file name must be the id "${x.id}"`)
    if (bad.length) problems.push(...bad.map((p) => `${f}: ${p}`))
    else extractors.push(x)
  }
  return { extractors, problems }
}

// A clean copy of one tree: Git objects only, so nothing in the worktree or the real index is touched.
function materialize(repo, tree, links) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'masterdevs-tree-'))
  const index = path.join(os.tmpdir(), `masterdevs-structure-${process.pid}-${revOf([tree, dir])}`)
  try {
    const env = { GIT_INDEX_FILE: index }
    if (!git(repo, ['read-tree', tree], env).ok) throw new UsageError(`cannot read tree ${tree}`)
    if (!git(repo, ['checkout-index', '-a', '-f', `--prefix=${dir}/`], env).ok) throw new UsageError(`cannot copy tree ${tree}`)
  } finally {
    fs.rmSync(index, { force: true })
  }
  for (const l of links) {
    const from = path.join(repo, l), to = path.join(dir, l)
    if (fs.existsSync(from) && !fs.existsSync(to)) { fs.mkdirSync(path.dirname(to), { recursive: true }); fs.symlinkSync(from, to) }
  }
  return dir
}

function cacheDir(repo) {
  const r = git(repo, ['rev-parse', '--git-common-dir'])
  return r.ok ? path.join(path.resolve(repo, r.out.trim()), 'masterdevs', 'snapshots') : null
}

function cleanPart(part, source) {
  const out = { entities: [], relations: [], limitations: [] }
  for (const e of arr(part && part.entities)) {
    if (e && txt(e.id) && txt(e.kind)) out.entities.push({ ...e, source, category: CATEGORIES.includes(e.category) ? e.category : CATEGORY_OF[e.kind] || 'architecture' })
    else out.limitations.push({ construct: 'malformed entity', why: `${source} wrote an entity without an id or kind`, source })
  }
  for (const r of arr(part && part.relations)) {
    if (r && txt(r.from) && txt(r.to) && txt(r.kind)) out.relations.push({ ...r, source })
    else out.limitations.push({ construct: 'malformed relation', why: `${source} wrote a relation without from, to or kind`, source })
  }
  for (const l of arr(part && part.limitations)) if (l && txt(l.construct)) out.limitations.push({ ...l, source })
  return out
}

// One revision's structure, from every extractor. A failed extractor is recorded as failed: its part of
// the code is not "unchanged", it is unknown.
export async function snapshot(repo, tree, extractors) {
  const config = revOf(extractors)
  const cache = cacheDir(repo)
  const file = cache && path.join(cache, `${tree}-${config}.json`)
  if (file && fs.existsSync(file)) {
    try { return { ...JSON.parse(fs.readFileSync(file, 'utf8')), cached: true } } catch { /* rebuild it */ }
  }
  const snap = { schema: 'snapshot/1', revision: tree, config, extractors: [], entities: [], relations: [], limitations: [] }
  if (extractors.length) {
    const dir = materialize(repo, tree, [...new Set(extractors.flatMap((x) => arr(x.links)))])
    try {
      for (const x of extractors) {
        const out = path.join(dir, `.masterdevs-extract-${x.id}.json`)
        const cmd = x.command.split('{repo}').join(shellQuote(repo)).split('{out}').join(shellQuote(out))
        const r = await runCommand(cmd, [], dir, x.timeoutSeconds || 300)
        let part = null
        if (r.ok) { try { part = JSON.parse(fs.readFileSync(out, 'utf8')) } catch { part = null } }
        const outcome = r.timedOut ? 'timed-out' : r.exit === 127 ? 'unavailable' : !r.ok || !part ? 'failed' : 'passed'
        snap.extractors.push({ id: x.id, outcome, covers: arr(x.covers), ...(outcome === 'passed' ? {} : { outputTail: r.outputTail || 'wrote no JSON to {out}' }) })
        if (outcome !== 'passed') continue
        const clean = cleanPart(part, x.id)
        snap.entities.push(...clean.entities)
        snap.relations.push(...clean.relations)
        snap.limitations.push(...clean.limitations)
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
  if (file && snap.extractors.every((x) => x.outcome === 'passed')) {
    fs.mkdirSync(cache, { recursive: true })
    fs.writeFileSync(file, JSON.stringify(snap))
  }
  return snap
}

// ── Comparison ──────────────────────────────────────────────────────────────

function attrDiff(a = {}, b = {}) {
  const out = []
  for (const key of [...new Set([...Object.keys(a || {}), ...Object.keys(b || {})])].sort()) {
    const before = (a || {})[key], after = (b || {})[key]
    if (same(before, after)) continue
    if (Array.isArray(before) && Array.isArray(after)) {
      out.push({ key, added: after.filter((v) => !before.some((w) => same(v, w))), removed: before.filter((v) => !after.some((w) => same(v, w))) })
    } else out.push({ key, before: before ?? null, after: after ?? null })
  }
  return out
}

const breaks = (category, change, diffs) => (['api', 'data'].includes(category) && change === 'removed') ||
  diffs.some((d) => (SHRINKS.includes(d.key) && arr(d.removed).length) || (GROWS.includes(d.key) && arr(d.added).length) ||
    (FIXED.includes(d.key) && 'before' in d && d.before !== null) || (/^(null|nullable)$/.test(d.key) && d.before === true && d.after === false))

// Base and head matched by id. A removed and an added part of the same kind with the same fingerprint are
// one part renamed or moved, not a deletion and an addition.
export function compareSnapshots(base, head) {
  const B = new Map(base.entities.map((e) => [e.id, e])), H = new Map(head.entities.map((e) => [e.id, e]))
  const removed = base.entities.filter((e) => !H.has(e.id)), added = head.entities.filter((e) => !B.has(e.id))
  const renamedTo = new Map()
  for (const b of removed) {
    const h = added.find((x) => x.kind === b.kind && txt(b.fingerprint) && x.fingerprint === b.fingerprint && ![...renamedTo.values()].includes(x.id))
    if (h) renamedTo.set(b.id, h.id)
  }
  const changes = []
  const push = (b, h, change, extra = {}) => {
    const e = h || b
    const diffs = attrDiff(b && b.attrs, h && h.attrs)
    changes.push({ id: e.id, kind: e.kind, name: e.name || e.id, category: e.category, change, ...extra,
      attrs: diffs, breaking: breaks(e.category, change, diffs),
      refs: { ...(b && b.ref ? { base: b.ref } : {}), ...(h && h.ref ? { head: h.ref } : {}) },
      inferred: !!((b && b.inferred) || (h && h.inferred)), source: e.source })
  }
  for (const b of removed) {
    const to = renamedTo.get(b.id)
    if (!to) { push(b, null, 'removed'); continue }
    const h = H.get(to)
    push(b, h, (b.name || b.id) === (h.name || h.id) ? 'moved' : 'renamed', { from: b.id, confidence: 'high', evidence: [`the same fingerprint at base (${b.ref || b.id}) and head (${h.ref || h.id})`] })
  }
  for (const h of added) if (![...renamedTo.values()].includes(h.id)) push(null, h, 'added')
  for (const h of head.entities) {
    const b = B.get(h.id)
    if (!b) continue
    const moved = pathOf(b.ref) !== pathOf(h.ref)
    if (!same(b.attrs, h.attrs) || (txt(b.fingerprint) && b.fingerprint !== h.fingerprint)) push(b, h, 'modified', moved ? { moved: true } : {})
    else if (moved) push(b, h, 'moved', { confidence: 'high', evidence: ['the same id at a new place'] })
  }
  // Links compared after renames are mapped, so a renamed part keeps its links.
  const map = (id) => renamedTo.get(id) || id
  const key = (r) => `${map(r.from)}|${r.kind}|${map(r.to)}`
  const BR = new Map(base.relations.map((r) => [key(r), r])), HR = new Map(head.relations.map((r) => [`${r.from}|${r.kind}|${r.to}`, r]))
  const relations = []
  for (const [k, r] of HR) {
    const b = BR.get(k)
    if (!b) relations.push({ ...r, change: 'added' })
    else if (!same(b.attrs, r.attrs)) relations.push({ ...r, change: 'modified', before: b.attrs || {}, after: r.attrs || {}, baseRef: b.ref })
  }
  for (const [k, r] of BR) if (!HR.has(k)) relations.push({ ...r, from: map(r.from), to: map(r.to), change: 'removed' })
  return { changes, relations, renamedTo: Object.fromEntries(renamedTo) }
}

// ── Significance, plan scope and review units ───────────────────────────────

function weigh(c, protectedFile) {
  const reasons = []
  if (c.breaking) reasons.push('can break a caller or stored data')
  if (c.attrs.some((d) => SECURITY.test(d.key))) reasons.push('security')
  if (c.category === 'data' && c.change === 'removed') reasons.push('hard to reverse')
  if (c.category === 'tests' && c.attrs.some((d) => d.key === 'skipped' && d.after === true)) reasons.push('a test was disabled')
  if (protectedFile) reasons.push('a protected acceptance file')
  if (c.design === 'unexpected' && c.category !== 'tests') reasons.push('not in the plan')
  const high = reasons.length > 0
  if (c.category === 'api') reasons.push('public interface')
  if (c.category === 'data') reasons.push('persistence')
  if (c.category === 'workflow') reasons.push('runs in production')
  const quiet = c.category === 'tests' || ((c.change === 'renamed' || c.change === 'moved') && c.confidence === 'high' && !c.attrs.length)
  return { risk: high ? 'high' : quiet ? 'low' : 'medium', reasons }
}

// expected: a file the plan names; permitted detail: a test or fixture beside it; unexpected: neither.
// With no plan nothing is classified, and the page says so.
function designOf(file, category, planned) {
  if (!planned) return 'unclassified'
  if (planned.has(file)) return 'expected'
  return category === 'tests' ? 'permitted detail' : 'unexpected'
}

function componentsOf(items, links) {
  const parent = new Map(items.map((i) => [i, i]))
  const find = (x) => (parent.get(x) === x ? x : (parent.set(x, find(parent.get(x))), parent.get(x)))
  for (const [a, b] of links) if (parent.has(a) && parent.has(b)) parent.set(find(a), find(b))
  const groups = new Map()
  for (const i of items) { const r = find(i); groups.set(r, [...(groups.get(r) || []), i]) }
  return [...groups.values()]
}

function diagramsOf(unit, head, base, urlOf) {
  const ids = new Set(unit.changes.map((c) => c.id))
  const all = new Map([...base.entities, ...head.entities].map((e) => [e.id, e]))
  const changeOf = new Map(unit.changes.map((c) => [c.id, c.change === 'added' ? 'new' : c.change === 'removed' ? 'removed' : 'changed']))
  const node = (id, side = 'head') => { const e = all.get(id) || { id, name: id }; return { id, label: e.name || id, ref: e.ref, url: urlOf(side, e.ref), change: changeOf.get(id) || 'same', inferred: !!e.inferred } }
  const rels = unit.relations
  const out = []
  // Data: the changed models and their links, removed links shown in place (an overlay of base and head).
  const dataIds = [...ids].filter((id) => (all.get(id) || {}).category === 'data' && /model|table/.test((all.get(id) || {}).kind))
  if (dataIds.length) {
    const near = head.relations.filter((r) => dataIds.includes(r.from) || dataIds.includes(r.to)).filter((r) => (all.get(r.from) || {}).category === 'data' && (all.get(r.to) || {}).category === 'data')
    const edges = [...near.map((r) => ({ from: r.from, to: r.to, label: r.kind, ref: r.ref, url: urlOf('head', r.ref), inferred: !!r.inferred, change: (rels.find((x) => x.from === r.from && x.to === r.to && x.kind === r.kind) || {}).change === 'added' ? 'new' : 'same' })),
      ...rels.filter((r) => r.change === 'removed' && (dataIds.includes(r.from) || dataIds.includes(r.to))).map((r) => ({ from: r.from, to: r.to, label: r.kind, ref: r.ref, url: urlOf('base', r.ref), change: 'removed' }))]
    const nodeIds = [...new Set([...dataIds, ...edges.flatMap((e) => [e.from, e.to])])].slice(0, 25)
    out.push({ kind: 'entity', title: 'Data model: changed tables and their links', nodes: nodeIds.map((id) => node(id)), edges: edges.filter((e) => nodeIds.includes(e.from) && nodeIds.includes(e.to)) })
  }
  // Workflows: what each changed workflow calls, in order, before and after. Calls that share
  // `attrs.parallel` run in parallel.
  for (const w of [...new Set([...[...ids].filter((id) => /workflow/.test((all.get(id) || {}).kind)), ...rels.filter((r) => /workflow/.test((all.get(r.from) || {}).kind)).map((r) => r.from)])]) {
    const seq = (snap, side) => snap.relations.filter((r) => r.from === w).sort((a, b) => ((a.attrs || {}).order ?? 0) - ((b.attrs || {}).order ?? 0))
      .map((r) => ({ from: r.from, to: r.to, label: r.kind, ref: r.ref, url: urlOf(side, r.ref), inferred: !!r.inferred, group: txt((r.attrs || {}).parallel) }))
    const before = seq(base, 'base'), after = seq(head, 'head')
    if (same(before.map((e) => [e.to, e.group]), after.map((e) => [e.to, e.group]))) continue
    for (const [edges, side] of [[before, 'base'], [after, 'head']]) {
      if (!edges.length) continue
      out.push({ kind: 'sequence', shows: side, title: `${(all.get(w) || {}).name || w}: what it runs`, nodes: [...new Set([w, ...edges.map((e) => e.to)])].map((id) => node(id, side)), edges })
    }
  }
  // Everything else: the links that changed, with their two ends.
  const other = rels.filter((r) => !(dataIds.includes(r.from) || dataIds.includes(r.to)) && !/workflow/.test((all.get(r.from) || {}).kind))
  if (other.length) {
    const edges = other.slice(0, 30).map((r) => ({ from: r.from, to: r.to, label: r.kind, ref: r.ref, url: urlOf(r.change === 'removed' ? 'base' : 'head', r.ref), inferred: !!r.inferred, change: r.change === 'added' ? 'new' : r.change }))
    out.push({ kind: 'flow', title: 'Links that changed', nodes: [...new Set(edges.flatMap((e) => [e.from, e.to]))].map((id) => node(id)), edges })
  }
  return out
}

// Units by engineering purpose: a plan step when there is a plan, otherwise parts joined by the links
// between them. Tests and fixtures with no link to changed code form their own unit, whatever their size.
export function reviewUnits({ cmp, files, head, base, plan, protectedGlobs = [], urlOf = () => null }) {
  const planned = plan && arr(plan.steps).length ? new Set(planFiles(plan)) : null
  const isProtected = (f) => protectedGlobs.some((g) => globMatch(g, f))
  const fileCategory = (f) => (TEST_FILE.test(f) ? 'tests' : 'architecture')
  for (const c of cmp.changes) {
    const f = pathOf(c.refs.head || c.refs.base)
    c.file = f
    c.design = designOf(f, c.category, planned)
    Object.assign(c, weigh(c, isProtected(f)))
  }
  const entity = new Map([...base.entities, ...head.entities].map((e) => [e.id, e]))
  for (const r of cmp.relations) {
    const ends = [r.from, r.to].map((id) => entity.get(id)).filter(Boolean)
    r.file = pathOf(r.ref || r.baseRef)
    r.category = (entity.get(r.from) || {}).category || 'architecture'
    r.fromName = (entity.get(r.from) || {}).name || r.from
    r.unexpected = !!planned && r.change === 'added' && ends.some((e) => !planned.has(pathOf(e.ref)))
    r.design = r.unexpected ? 'unexpected' : designOf(r.file, r.category, planned)
    r.risk = r.design === 'unexpected' ? 'high' : 'medium'
  }
  const covered = new Set([...cmp.changes.map((c) => c.file), ...cmp.relations.map((r) => r.file)])
  const fileItems = files.map((f) => ({ ...f, category: fileCategory(f.file), design: designOf(f.file, fileCategory(f.file), planned),
    risk: isProtected(f.file) ? 'high' : 'low', reasons: isProtected(f.file) ? ['a protected acceptance file'] : [] }))
  const units = []
  const addUnit = (purpose, purposeFrom, changes, relations, unitFiles, step) => {
    if (!changes.length && !relations.length && !unitFiles.length) return
    const risks = [...changes, ...relations, ...unitFiles].map((x) => RISK.indexOf(x.risk))
    const fileSet = new Set([...changes, ...relations, ...unitFiles].map((x) => x.file).filter(Boolean))
    units.push({ id: `U${units.length + 1}`, purpose, purposeFrom, risk: RISK[Math.max(0, ...risks)],
      categories: [...new Set([...changes, ...relations, ...unitFiles].map((x) => x.category))],
      components: [...new Set([...changes.map((c) => c.name), ...relations.map((r) => r.fromName)])].slice(0, 12),
      design: [...new Set([...changes, ...relations, ...unitFiles].map((x) => x.design))],
      confidence: changes.some((c) => c.inferred) || relations.some((r) => r.inferred) ? 'low' : 'high',
      changes, relations, files: unitFiles,
      verification: step ? [...arr(step.tests).map((t) => `${t.name}${t.protects ? ` — protects ${t.protects}` : ''}`), ...arr(step.acceptance).map(txt)].filter(Boolean) : [],
      decisions: arr(plan && plan.decisions).filter((d) => arr(d.diagrams).some((g) => arr(g.nodes).some((n) => n && fileSet.has(pathOf(n.ref))))).map((d) => d.id),
      refs: [...fileSet].sort() })
  }
  let restChanges = cmp.changes, restRelations = cmp.relations, restFiles = fileItems
  if (planned) {
    for (const step of arr(plan.steps)) {
      const own = new Set(planFiles({ steps: [step] }))
      const take = (xs, f) => { const mine = xs.filter((x) => own.has(f(x))); return [mine, xs.filter((x) => !own.has(f(x)))] }
      let mine, mineR, mineF
      ;[mine, restChanges] = take(restChanges, (c) => c.file)
      ;[mineR, restRelations] = take(restRelations, (r) => r.file)
      ;[mineF, restFiles] = take(restFiles, (f) => f.file)
      addUnit(txt(step.title) || 'A plan step', 'plan step', mine, mineR, mineF.filter((f) => !covered.has(f.file)), step)
    }
  }
  // What is left: parts joined by a changed link or a shared file. A changed link belongs with the part it
  // starts from.
  const ids = [...new Set([...restChanges.map((c) => c.id), ...restRelations.map((r) => r.from)])]
  const links = [...restRelations.map((r) => [r.from, r.to]), ...head.relations.map((r) => [r.from, r.to]),
    ...restChanges.flatMap((a) => restChanges.filter((b) => b.file === a.file).map((b) => [a.id, b.id])),
    ...restRelations.flatMap((r) => restChanges.filter((c) => c.file === r.file).map((c) => [r.from, c.id]))]
  for (const group of componentsOf(ids, links)) {
    const changes = restChanges.filter((c) => group.includes(c.id))
    const relations = restRelations.filter((r) => group.includes(r.from))
    const top = [...changes, ...relations].reduce((n, c) => ({ ...n, [c.category]: (n[c.category] || 0) + 1 }), {})
    const main = Object.keys(top).sort((a, b) => top[b] - top[a])[0]
    const names = [...new Set([...changes.map((c) => c.name), ...relations.map((r) => r.fromName)])]
    const label = `${CATEGORY_WORDS[main] || 'Code'}: ${names.slice(0, 3).join(', ')}${names.length > 3 ? ` and ${names.length - 3} more` : ''}`
    addUnit(planned ? `Not in the plan — ${label}` : label, 'grouping', changes, relations,
      [])
  }
  const loose = restFiles.filter((f) => !covered.has(f.file))
  addUnit('Tests and fixtures', 'grouping', [], [], loose.filter((f) => f.category === 'tests'))
  addUnit(planned ? 'Not in the plan — other files' : 'Other files', 'grouping', [], [], loose.filter((f) => f.category !== 'tests'))
  for (const u of units) u.diagrams = diagramsOf(u, head, base, urlOf)
  return units.sort((a, b) => RISK.indexOf(b.risk) - RISK.indexOf(a.risk)).map((u, i) => ({ ...u, id: `U${i + 1}` }))
}

// ── The whole review ────────────────────────────────────────────────────────

function lineCounts(repo, from, to) {
  const r = git(repo, ['diff-tree', '-r', '--no-renames', '--numstat', '-z', from, to])
  const out = new Map()
  for (const rec of (r.ok ? r.out : '').split('\0').filter(Boolean)) {
    const [add, del, file] = rec.split('\t')
    if (file) out.set(file, { added: Number(add) || 0, removed: Number(del) || 0 })
  }
  return out
}

export async function structuralReview(repo, { base, head, plan = null, sourceUrl = null }) {
  const { extractors, problems } = loadExtractors(repo)
  const [b, h] = [await snapshot(repo, base.revision, extractors), await snapshot(repo, head.revision, extractors)]
  const lines = lineCounts(repo, base.revision, head.revision)
  const files = changesBetween(repo, base.revision, head.revision).map((c) => ({ file: c.file, status: c.status, ...(lines.get(c.file) || {}) }))
  const urlOf = (side, ref) => {
    if (!sourceUrl || !ref || !/^https:\/\//.test(sourceUrl)) return null
    const rev = side === 'base' ? base.commit || base.revision : head.commit || head.revision
    const [, file, line] = txt(ref).match(/^(.*?)(?::(\d+))?(?::\d+)?$/) || []
    return sourceUrl.split('{rev}').join(encodeURIComponent(rev)).split('{path}').join(file.split('/').map(encodeURIComponent).join('/')).split('{line}').join(line || '1')
  }
  const cmp = compareSnapshots(b, h)
  const units = reviewUnits({ cmp, files, head: h, base: b, plan, protectedGlobs: loadConfig(repo).protected, urlOf })
  const passed = (s) => s.extractors.filter((x) => x.outcome === 'passed')
  const coveredBy = (f) => passed(b).concat(passed(h)).some((x) => x.covers.some((g) => globMatch(g, f)))
  const uncovered = files.map((f) => f.file).filter((f) => !coveredBy(f))
  const failed = [...b.extractors, ...h.extractors].filter((x) => x.outcome !== 'passed').map((x) => ({ id: x.id, outcome: x.outcome, outputTail: x.outputTail }))
  const changedFiles = new Set(files.map((f) => f.file))
  const limitations = [...b.limitations, ...h.limitations].filter((l) => !l.ref || changedFiles.has(pathOf(l.ref)))
  const all = units.flatMap((u) => u.changes)
  const summary = {
    units: units.length, files: files.length, highRisk: units.filter((u) => u.risk === 'high').length,
    breaking: all.filter((c) => c.breaking).map((c) => c.name),
    unexpected: all.filter((c) => c.design === 'unexpected').length + units.flatMap((u) => u.relations).filter((r) => r.unexpected).length,
    inferred: all.filter((c) => c.inferred).length + units.flatMap((u) => u.relations).filter((r) => r.inferred).length,
    covered: files.length - uncovered.length, limitations: limitations.length,
  }
  return {
    schema: 'structure-diff/1', base, head, plan: !!plan, outcome: failed.length || problems.length || !extractors.length ? 'partial' : 'complete',
    summary, coverage: { extractors: extractors.map((x) => x.id), uncovered, failed, problems, cached: !!(b.cached && h.cached) },
    limitations, units, reviews: [],
  }
}

export function headline(r) {
  const s = r.summary
  return [`${s.units} review unit${s.units === 1 ? '' : 's'} from ${s.files} changed file${s.files === 1 ? '' : 's'}; ${s.highRisk} need care first.`,
    s.breaking.length ? `Can break a caller or stored data: ${s.breaking.join(', ')}.` : '',
    r.plan ? `${s.unexpected} change${s.unexpected === 1 ? '' : 's'} the plan does not name.` : 'No plan: nothing is marked expected or unexpected.',
    r.coverage.extractors.length ? `The repository's extractors cover ${s.covered} of ${s.files} changed files${r.coverage.failed.length ? `; ${r.coverage.failed.length} extraction(s) did not finish` : ''}.`
      : 'No extractor is set up, so this lists files only; read the diff for structure.',
  ].filter(Boolean)
}

export function markdownOf(r) {
  const row = (u) => `| ${u.id} | ${u.risk} | ${u.purpose.replace(/\|/g, '\\|')} | ${u.categories.map((c) => CATEGORY_WORDS[c] || c).join(', ')} | ${u.design.join(', ')} |`
  return [`## Structural review`, '', ...headline(r).map((l) => `- ${l}`), '',
    '| Unit | Risk | Purpose | Kind | Plan |', '|---|---|---|---|---|', ...r.units.map(row), '',
    r.coverage.uncovered.length ? `Not covered by an extractor: ${r.coverage.uncovered.map((f) => `\`${f}\``).join(', ')}.` : '',
    r.limitations.length ? `What the extractors could not resolve: ${r.limitations.map((l) => `${l.construct}${l.ref ? ` (\`${l.ref}\`)` : ''}`).join('; ')}.` : '',
    '', '_This groups the change by purpose; it does not replace reading the diff._', ''].join('\n')
}

// ── The page ────────────────────────────────────────────────────────────────

const RISK_TONE = { high: 'bad', medium: 'warn', low: '' }
function changeRow(c) {
  const diffs = c.attrs.map((d) => 'before' in d ? `${d.key}: ${JSON.stringify(d.before)} → ${JSON.stringify(d.after)}`
    : `${d.key}: ${d.added.length ? `+ ${d.added.map((v) => JSON.stringify(v)).join(', ')}` : ''}${d.added.length && d.removed.length ? '; ' : ''}${d.removed.length ? `− ${d.removed.map((v) => JSON.stringify(v)).join(', ')}` : ''}`)
  return `<li><b>${esc(c.name)}</b> ${tag(c.change)} ${tag(c.kind)}${c.breaking ? ` ${tag('can break callers', 'bad')}` : ''}${c.inferred ? ` ${tag('inferred')}` : ''}` +
    `${c.design !== 'unclassified' ? ` ${tag(c.design, c.design === 'unexpected' ? 'warn' : '')}` : ''}` +
    `${c.from ? ` <span class="muted">was ${esc(c.from)}</span>` : ''}` +
    `${diffs.length ? `<ul>${diffs.map((d) => `<li><code>${esc(d)}</code></li>`).join('')}</ul>` : ''}` +
    `<p class="muted">${[c.refs.base ? `base <code>${esc(c.refs.base)}</code>` : '', c.refs.head ? `head <code>${esc(c.refs.head)}</code>` : '', ...arr(c.evidence).map(esc), c.reasons.length ? esc(c.reasons.join('; ')) : ''].filter(Boolean).join(' · ')}</p></li>`
}
const relRow = (r) => `<li>${esc(r.from)} → ${esc(r.to)} ${tag(r.kind)} ${tag(r.change)}${r.unexpected ? ` ${tag('not in the plan', 'warn')}` : ''}${r.inferred ? ` ${tag(`inferred${r.confidence ? `, ${r.confidence} confidence` : ''}`)}` : ''}` +
  `${r.change === 'modified' ? ` <code>${esc(JSON.stringify(r.before))} → ${esc(JSON.stringify(r.after))}</code>` : ''}${r.ref || r.baseRef ? ` <span class="muted">— <code>${esc(r.ref || r.baseRef)}</code></span>` : ''}</li>`
const fileRow = (f) => `<li><code>${esc(f.file)}</code> ${tag(f.status === 'A' ? 'added' : f.status === 'D' ? 'removed' : 'modified')} <span class="muted">+${f.added || 0} −${f.removed || 0}</span>${f.reasons.length ? ` ${tag(f.reasons[0], 'bad')}` : ''}</li>`

function unitCard(u) {
  return `<article class="card" id="u-${esc(u.id)}" data-risk="${esc(u.risk)}" data-cats="${esc(u.categories.join(' '))}" data-design="${esc(u.design.join('|'))}" data-conf="${esc(u.confidence)}" data-names="${esc(u.components.join(' ').toLowerCase())}">` +
    `<p class="muted">${esc(u.id)} · ${u.purposeFrom === 'plan step' ? 'a plan step' : 'grouped by the links between parts'}</p>` +
    `<h2>${esc(u.purpose)}</h2><p class="tags">${tag(`${u.risk} risk`, RISK_TONE[u.risk])} ${u.categories.map((c) => tag(CATEGORY_WORDS[c] || c)).join(' ')}${u.confidence === 'low' ? ` ${tag('has inferred parts')}` : ''}</p>` +
    (u.changes.length ? `<div class="f"><h3>What changed</h3><ul class="rows">${u.changes.map(changeRow).join('')}</ul></div>` : '') +
    (u.relations.length ? `<div class="f"><h3>Links</h3><ul class="rows">${u.relations.map(relRow).join('')}</ul></div>` : '') +
    u.diagrams.map(diagramHtml).join('') +
    (u.files.length ? `<details class="more"><summary>${u.files.length} file${u.files.length === 1 ? '' : 's'} with no extracted structure</summary><ul class="rows">${u.files.map(fileRow).join('')}</ul></details>` : '') +
    list('How it is verified', u.verification) + list('Decisions', u.decisions) +
    `<details class="more"><summary>Source</summary><ul>${u.refs.map((f) => `<li><code>${esc(f)}</code></li>`).join('')}</ul></details>` +
    `<label class="check"><input type="checkbox" class="seen" name="seen-${esc(u.id)}" value="${esc(u.id)}"> Reviewed</label></article>`
}

export function renderPage(r, { standalone = false } = {}) {
  const s = r.summary
  const counts = [['Units', s.units, ''], ['High risk', s.highRisk, s.highRisk ? 'bad' : 'ok'], ['Can break callers', s.breaking.length, s.breaking.length ? 'bad' : ''],
    ['Not in the plan', r.plan ? s.unexpected : '—', s.unexpected ? 'warn' : ''], ['Inferred', s.inferred, ''], ['Files covered', `${s.covered}/${s.files}`, s.covered < s.files ? 'warn' : 'ok']]
  const gaps = [...r.coverage.failed.map((f) => `The extractor ${f.id} ${f.outcome === 'passed' ? '' : f.outcome}: ${f.outputTail || ''}`),
    ...r.coverage.problems, ...(r.coverage.uncovered.length ? [`Not covered by any extractor: ${r.coverage.uncovered.join(', ')}`] : []),
    ...r.limitations.map((l) => `${l.construct}${l.ref ? ` at ${l.ref}` : ''}: ${l.why || 'not resolved'}`)]
  const opts = (name, values) => `<label class="lbl">${esc(name)} <select name="${esc(name.toLowerCase())}" data-filter="${esc(name.toLowerCase())}"><option value="">All</option>${values.map(([v, w]) => `<option value="${esc(v)}">${esc(w)}</option>`).join('')}</select></label>`
  const body = `<header><h1>Structural review</h1><p class="lede">${headline(r).map(esc).join(' ')}</p>
<p class="muted">Base <code>${esc(r.base.label || short(r.base.revision))}</code> → head <code>${esc(r.head.label || short(r.head.revision))}</code>. This groups the change by purpose; it does not replace reading the diff.</p>
<ul class="counts">${counts.map(([w, v, tone]) => `<li class="${tone}"><b>${esc(v)}</b> ${esc(w)}</li>`).join('')}</ul>
${gaps.length ? `<div class="warnbox"><h2>What this page cannot show</h2><ul>${gaps.map((g) => `<li>${esc(g)}</li>`).join('')}</ul></div>` : ''}
<div class="filters">${opts('Risk', RISK.slice().reverse().map((x) => [x, x]))}${opts('Kind', CATEGORIES.map((c) => [c, CATEGORY_WORDS[c]]))}${opts('Plan', ['expected', 'permitted detail', 'unexpected', 'unclassified'].map((x) => [x, x]))}${opts('Confidence', [['low', 'has inferred parts'], ['high', 'all extracted']])}
<label class="lbl">Component <input type="search" name="component" data-filter="component" placeholder="A name"></label></div></header>
<nav class="overview" aria-label="Review units"><h2>Units</h2><ol>${r.units.map((u) => `<li><a href="#u-${esc(u.id)}">${esc(u.id)} · ${esc(u.purpose)}</a> ${tag(u.risk, RISK_TONE[u.risk])}</li>`).join('') || '<li>Nothing changed.</li>'}</ol></nav>
<section class="cards">${r.units.map(unitCard).join('')}</section>
<label class="lbl">Material changes this page missed (one per line) <textarea id="missed" name="missed" rows="3"></textarea></label>
${sendBar('<span id="seen" class="muted"></span>', '<button type="button" class="btn primary" id="final">Send review</button><button type="button" class="btn" id="copy">Copy answers</button>')}`
  return pageHtml({ title: 'Structural Review', css: CSS, body, data: { units: r.units.map((u) => u.id) }, client: CLIENT }, { standalone })
}

const CSS = `
.filters { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 8px; margin-top: 12px; }
.rows { margin: 0; padding-left: 1.2em; display: grid; gap: 6px; } .rows ul { margin: 4px 0 0; padding-left: 1.2em; }
.check { display: flex; gap: 6px; align-items: center; border-top: 1px solid var(--line); padding-top: 10px; }
.card.hide { display: none; }
`

const CLIENT = `(function () {
  var cards = Array.prototype.slice.call(document.querySelectorAll('.card'))
  var filters = Array.prototype.slice.call(document.querySelectorAll('[data-filter]'))
  function apply() {
    var f = {}
    filters.forEach(function (el) { f[el.getAttribute('data-filter')] = el.value.trim().toLowerCase() })
    cards.forEach(function (c) {
      var ok = (!f.risk || c.getAttribute('data-risk') === f.risk) &&
        (!f.kind || c.getAttribute('data-cats').split(' ').indexOf(f.kind) >= 0) &&
        (!f.plan || c.getAttribute('data-design').split('|').indexOf(f.plan) >= 0) &&
        (!f.confidence || c.getAttribute('data-conf') === f.confidence) &&
        (!f.component || c.getAttribute('data-names').indexOf(f.component) >= 0)
      c.classList.toggle('hide', !ok)
    })
  }
  filters.forEach(function (el) { el.addEventListener('input', apply); el.addEventListener('change', apply) })
  var boxes = Array.prototype.slice.call(document.querySelectorAll('.seen'))
  function count() { document.getElementById('seen').textContent = boxes.filter(function (b) { return b.checked }).length + ' of ' + boxes.length + ' reviewed' }
  boxes.forEach(function (b) { b.addEventListener('change', count) })
  function payload() {
    return { schema: 'structure-review/1', minutes: review.minutes(),
      reviewed: boxes.filter(function (b) { return b.checked }).map(function (b) { return b.value }),
      missed: document.getElementById('missed').value.split('\\n').map(function (l) { return l.trim() }).filter(Boolean) }
  }
  document.getElementById('final').addEventListener('click', function () { review.send(payload(), true) })
  document.getElementById('copy').addEventListener('click', function () { review.copy(payload()) })
  count()
})()`

// ── The reviewer's answer ───────────────────────────────────────────────────

// Review time and what the page missed, kept with the review: the measure of whether it helps.
export function recordFeedback(review, answer, by, now) {
  if (!txt(by)) throw new UsageError('feedback needs --by <person>')
  if (!answer || answer.schema !== 'structure-review/1') throw new UsageError('the answer is not a structure-review/1 record')
  const known = new Set(review.units.map((u) => u.id))
  const entry = { by, at: now, minutes: Number(answer.minutes) || 0, reviewed: arr(answer.reviewed).filter((id) => known.has(id)), missed: arr(answer.missed).map(txt).filter(Boolean) }
  return { ...review, reviews: [...arr(review.reviews), entry] }
}

// ── Command line ────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const [command, ...rest] = argv
  const opts = { command, repo: '.', standalone: false }
  const valued = new Set(['--repo', '--base', '--head', '--run-dir', '--since', '--plan', '--out', '--source-url', '--file', '--by'])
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
  return opts
}

const readJson = (file, what) => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch (e) { throw new UsageError(`cannot read ${what} ${file}: ${e.code === 'ENOENT' ? 'not found' : e.message}`) }
}

function side(repo, rev, what) {
  const tree = git(repo, ['rev-parse', '--verify', '--quiet', `${rev}^{tree}`])
  if (!tree.ok || !tree.out.trim()) throw new UsageError(`${what} ${rev} is not a revision in this repository`)
  const commit = git(repo, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`])
  return { label: rev, revision: tree.out.trim(), ...(commit.ok && commit.out.trim() ? { commit: commit.out.trim() } : {}) }
}

export async function main(argv) {
  const opts = parseArgs(argv)
  const repo = path.resolve(opts.repo)
  switch (opts.command) {
    case 'check': {
      const { extractors, problems } = loadExtractors(repo)
      return { code: problems.length ? 1 : 0, out: { extractors: extractors.map((x) => x.id), problems } }
    }
    case 'diff': {
      if (!opts.base && !opts.since) throw new UsageError('diff needs --base <rev>, or --run-dir and --since <checkpoint>')
      const base = opts.base ? side(repo, opts.base, 'base') : { label: `checkpoint ${opts.since}`, revision: checkpointTree(opts.runDir, opts.since) }
      let head
      if (opts.head) head = side(repo, opts.head, 'head')
      else {
        const tree = treeFingerprint(repo)
        if (!tree) throw new UsageError('cannot fingerprint the worktree')
        head = { label: 'working tree', revision: tree }
      }
      const planFile = opts.plan || (opts.runDir && fs.existsSync(path.join(opts.runDir, 'plan.json')) ? path.join(opts.runDir, 'plan.json') : null)
      const review = await structuralReview(repo, { base, head, plan: planFile ? readJson(planFile, 'plan') : null, sourceUrl: opts.sourceUrl })
      if (!opts.out) {
        return { code: 0, out: { outcome: review.outcome, headline: headline(review), coverage: review.coverage,
          units: review.units.map((u) => ({ id: u.id, purpose: u.purpose, risk: u.risk, design: u.design, refs: u.refs,
            changes: u.changes.map((c) => ({ name: c.name, change: c.change, breaking: c.breaking, design: c.design, refs: c.refs, reasons: c.reasons })),
            links: u.relations.map((r) => ({ from: r.from, to: r.to, kind: r.kind, change: r.change, unexpected: r.unexpected, ref: r.ref || r.baseRef })) })) } }
      }
      fs.mkdirSync(opts.out, { recursive: true })
      const files = { json: path.join(opts.out, 'structure.json'), page: path.join(opts.out, 'structure.html'), markdown: path.join(opts.out, 'structure.md') }
      fs.writeFileSync(files.json, JSON.stringify(review, null, 2) + '\n')
      fs.writeFileSync(files.page, renderPage(review, { standalone: opts.standalone }))
      fs.writeFileSync(files.markdown, markdownOf(review))
      return { code: 0, out: { ...files, outcome: review.outcome, headline: headline(review) } }
    }
    case 'feedback': {
      if (!opts.out || !opts.file) throw new UsageError('feedback needs --out <dir> and --file <review.json>')
      const file = path.join(opts.out, 'structure.json')
      const next = recordFeedback(readJson(file, 'structural review'), readJson(opts.file, 'answer'), opts.by, new Date().toISOString())
      fs.writeFileSync(file, JSON.stringify(next, null, 2) + '\n')
      const last = next.reviews[next.reviews.length - 1]
      return { code: 0, out: { reviews: next.reviews.length, minutes: last.minutes, missed: last.missed.length } }
    }
    default:
      throw new UsageError('usage: structure.mjs diff|feedback|check (see the header of this file)')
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
    process.stderr.write(`structure: ${e.message}\n`)
    process.exit(2)
  }
}
