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
//   node review-page.mjs --run-dir <dir> --kind <kind> [--batch <n>] --summary
//   node review-page.mjs --run-dir <dir> --kind <kind> [--batch <n>] --doc [--not-reviewed] [--standalone]
//   node review-page.mjs --run-dir <dir> --doc-url <url>
//   node review-page.mjs --run-dir <dir> --answer <file>
//
// --summary prints the short text the session shows at a stop, before any page is made.
// --doc adds the document as a new tab of the one review document this worktree has, and writes that
// document. Every earlier tab stays in it, read-only, so the document is also the history of what was
// reviewed. --not-reviewed records a stage the reader went past from the summary: the tab is in the
// document, marked "Not reviewed", and nothing waits for an answer. --answer takes the answer the page sent
// and keeps it with the tab that waits; it refuses an answer that names another tab.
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
const USAGE = 'usage: node review-page.mjs --run-dir <dir> --kind design|plan|changes [--batch <n>] [--out <file>] [--standalone] [--title <text>] [--summary] [--doc [--not-reviewed]] | --run-dir <dir> --doc-url <url> | --run-dir <dir> --answer <file>'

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
// ids unique and the same for the same input. `blocks` names the overview blocks that have content: each one
// takes a comment of its own, so a reviewer can answer the summary without scrolling past the rest.
function collect(kind, data, blocks = []) {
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
  const refs = { sections: [], decisions: [], steps: [], changes: [], findings: [], testFiles: new Map(), tests: [], blocks: new Map() }
  add('overview', 'Overview')
  for (const b of blocks) refs.blocks.set(b.ref, add(b.ref, `${b.area} · ${b.title}`))
  for (const q of decisionsOf(kind, d)) refs.decisions.push(add(q.id, `${DECISION_KINDS[q.type][0]} · ${q.question}`))

  if (kind === 'design') {
    arr(obj(d.design).sections).forEach((raw) => {
      const s = obj(raw)
      const name = txt(s.name) || 'unnamed'
      refs.sections.push(add(`section:${txt(s.kind) || 'other'}:${name}`, `${kindHeading(s.kind)} · ${name}`))
    })
    if (arr(obj(d.design).patterns).length) refs.patterns = add('patterns', 'Patterns that apply')
  }

  if (kind === 'plan') {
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

// Which overview blocks have content is only known by rendering them, so the page is rendered twice: once
// to find the blocks, once with their comment slots numbered. Both callers go through here, so a slot on
// the page can never point at an item the payload does not know.
function layout(kind, d, batch, frozen = false) {
  const pageOf = (ctx) => (kind === 'design' ? designPage(d, ctx) : kind === 'plan' ? planPage(d, ctx) : changesPage(d, ctx))
  const probe = { refs: collect(kind, d).refs, index: new Map(), batch, toc: [], blocks: [], diagrams: [] }
  pageOf(probe)
  const { items, refs } = collect(kind, d, probe.blocks)
  // A frozen page is an earlier review kept for the record: it takes no comments.
  const ctx = { refs, index: new Map(items.map((it, i) => [it.id, i])), batch, toc: [], blocks: [], diagrams: [], frozen }
  return { items, refs, ctx, ...pageOf(ctx) }
}

export function itemsFor(kind, data) {
  return layout(kind, obj(data), null).items.map(({ id, label }) => ({ id, label }))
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
  // A comment on a selected phrase: the same shape, plus the phrase, so the reader of the payload knows
  // exactly which words it is about. `id` and `label` name the item the phrase sits in.
  const phrases = Array.isArray(s.phrases) ? s.phrases : []
  for (let i = 0; i < phrases.length; i++) {
    const p = phrases[i]
    if (!p || typeof p !== 'object') continue
    const text = typeof p.text === 'string' ? p.text.trim() : ''
    const quote = typeof p.quote === 'string' ? p.quote.replace(/\s+/g, ' ').trim() : ''
    if (!text || !quote) continue
    const id = typeof p.id === 'string' && p.id ? p.id : 'general'
    comments.push({ id: id, label: String(p.label || id), text: text, stop: false, quote: quote })
  }
  const excluded = []
  const raw = Array.isArray(s.excluded) ? s.excluded : []
  for (let i = 0; i < raw.length; i++) {
    if (typeof raw[i] === 'string' && excluded.indexOf(raw[i]) < 0) excluded.push(raw[i])
  }
  // A decision the reviewer saved or set aside. `planned` marks the choice the document is already
  // written on, so saving it asks for no change. What stops a go-ahead: a saved choice the document was
  // not written on, a question set aside that has no planned answer, or a needed answer not given.
  const picks = s.decisions && typeof s.decisions === 'object' ? s.decisions : {}
  const asked = Array.isArray(m.decisions) ? m.decisions : []
  const decisions = []
  let blocking = 0
  for (let i = 0; i < asked.length; i++) {
    const q = asked[i] || {}
    const choices = Array.isArray(q.choices) ? q.choices : []
    const mine = picks[q.id] && typeof picks[q.id] === 'object' ? picks[q.id] : {}
    const saved = typeof mine.saved === 'number' && choices[mine.saved] ? choices[mine.saved] : null
    const st = saved ? 'saved' : mine.deferred === true ? 'deferred' : 'open'
    let planned = false
    for (let k = 0; k < choices.length; k++) if (choices[k] && choices[k].planned === true) planned = true
    if (saved ? saved.planned !== true : st === 'deferred' ? !planned : q.needed === true) blocking++
    decisions.push({
      id: String(q.id), label: String(q.label || q.id), state: st,
      choice: saved ? String(saved.label) : '', planned: saved ? saved.planned === true : false,
    })
  }
  return {
    kind: typeof m.kind === 'string' ? m.kind : '',
    runDir: typeof m.runDir === 'string' ? m.runDir : '',
    batch: typeof m.batch === 'number' && isFinite(m.batch) ? m.batch : null,
    // The tab of the review document this answer is for. An answer for another tab is an old answer.
    tab: typeof m.tab === 'number' && isFinite(m.tab) ? m.tab : null,
    sentAt: typeof m.sentAt === 'string' ? m.sentAt : new Date().toISOString(),
    // The page has no approve or reject. Nothing to change is the go-ahead; anything else asks for a revision.
    goAhead: comments.length === 0 && excluded.length === 0 && blocking === 0,
    comments: comments,
    decisions: decisions,
    excludedTests: excluded,
  }
}

// ── small HTML builders (all text goes through esc) ─────────────────────────
const slot = (ctx, id) => (id && !ctx.frozen ? `<div class="cmt" data-ci="${ctx.index.get(id)}"></div>` : '')
const pre = (v) => `<pre>${esc(v)}</pre>`
const none = (msg) => `<p class="muted">${esc(msg)}</p>`
const badge = (label, tone) => `<span class="badge ${tone}">${esc(label)}</span>`
const fmtNum = (n) => (num(n) === null ? '' : num(n).toLocaleString('en-US'))

// ── readable text ───────────────────────────────────────────────────────────
// Agents write plain text that carries its own structure: blank lines, "- " and "1. " lists, `code`, a
// "Main risk:" lead-in, "(1) ...; (2) ..." run into one sentence, a few indented lines of code. Printed as
// one paragraph, that is a wall. These turn the structure the text already has into paragraphs, lists and
// code blocks. Nothing is reworded, and every piece is escaped before a tag goes round it.

// `code` spans. An unpaired backtick stays a backtick.
function inline(v) {
  const parts = txt(v).split('`')
  let out = ''
  for (let i = 0; i < parts.length; i++) {
    const paired = i % 2 === 1 && i < parts.length - 1
    if (paired && parts[i].trim()) out += `<code>${esc(parts[i])}</code>`
    else out += esc(`${i % 2 === 1 ? '`' : ''}${parts[i]}${paired ? '`' : ''}`)
  }
  return out
}

// A short label that opens a paragraph ("Main risk: ...") is set in bold, so a reader can scan for it.
const LEAD = /^([A-Z][^:`.\n]{1,60}):\s+(?=\S)/
function rich(v) {
  const s = txt(v)
  const m = LEAD.exec(s)
  if (!m || m[1].split(/\s+/).length > 8) return inline(s)
  return `<strong>${esc(m[1])}:</strong> ${inline(s.slice(m[0].length))}`
}

// "Order: (1) move the rule; (2) build the store; (3) switch." is a list written as one sentence. Only
// markers that count up from (1) or (a) with no gap are taken, so "f(1) and g(3)" stays a sentence.
function runIn(text) {
  const marks = [...text.matchAll(/(^|[\s:;,.])\((\d{1,2}|[a-h])\)\s+(?=\S)/g)]
  if (marks.length < 2) return null
  const letters = /[a-h]/.test(marks[0][2])
  if (!marks.every((m, i) => m[2] === (letters ? String.fromCharCode(97 + i) : String(i + 1)))) return null
  const items = marks.map((m, i) => {
    const next = marks[i + 1]
    return text.slice(m.index + m[0].length, next ? next.index + next[1].length : text.length).trim()
  })
  // The sentence that ends the last item also ends the list; what follows is ordinary text again.
  let tail = ''
  const last = items.length - 1
  const cut = items[last].search(/[.!?]\s+(?=[A-Z])/)
  if (cut >= 0) {
    tail = items[last].slice(cut + 1).trim()
    items[last] = items[last].slice(0, cut + 1)
  }
  return {
    lead: text.slice(0, marks[0].index + marks[0][1].length).trim(),
    items: items.map((it) => it.replace(/[;,]?(\s+(and|or))?$/, '')),
    letters,
    tail,
  }
}

const BULLET = /^\s*[-*•]\s+(\S.*)$/
const NUMBER = /^\s*(\d{1,2})[.)]\s+(\S.*)$/
const INDENTED = /^(\s{2,}|\t)\S/
// A line that can only be code: it opens with a bracket, ends by opening a block, is one markup tag, or
// starts with a keyword no sentence starts with.
const CODE_LINE = /^[{}[\]]|\{$|^<[A-Za-z][^>]*>$|^(def|function|const|let|var|import|export|interface|enum|SELECT|INSERT|CREATE|ALTER|select \*) /

// Each line is its own block: authors use a line break as a break. A blank line ends a list.
function blocksOf(v) {
  const out = []
  let last = null
  const open = (t, key) => {
    if (!last || last.t !== t) { last = { t, [key]: [] }; out.push(last) }
    return last[key]
  }
  for (const raw of txt(v).replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.replace(/\s+$/, '')
    if (!line.trim()) { last = null; continue }
    const bullet = BULLET.exec(line)
    const number = bullet ? null : NUMBER.exec(line)
    if (bullet) open('ul', 'items').push({ text: bullet[1] })
    else if (number) open('ol', 'items').push({ n: Number(number[1]), text: number[2] })
    else if (INDENTED.test(line) && last && (last.t === 'ul' || last.t === 'ol')) last.items[last.items.length - 1].text += ` ${line.trim()}`
    else if (INDENTED.test(line) || CODE_LINE.test(line.trim())) open('code', 'lines').push(line)
    else { last = { t: 'p', text: line.trim() }; out.push(last) }
  }
  return out
}

function dedent(lines) {
  const depth = Math.min(...lines.map((l) => /^\s*/.exec(l)[0].length))
  return lines.map((l) => l.slice(depth)).join('\n')
}

// One piece of text, with a run-in list opened out. `wrap` puts the text before and after the list in its
// own element: a paragraph in running text, nothing inside a list item.
function opened(text, wrap) {
  const run = runIn(text)
  if (!run) return wrap(rich(text))
  const list = `<ol${run.letters ? ' type="a"' : ''}>${run.items.map((it) => `<li>${rich(it)}</li>`).join('')}</ol>`
  return `${run.lead ? wrap(rich(run.lead)) : ''}${list}${run.tail ? wrap(rich(run.tail)) : ''}`
}
const paragraph = (text) => opened(text, (html) => `<p>${html}</p>`)
const listItem = (text) => `<li>${opened(text, (html) => html)}</li>`

function blockHtml(b) {
  if (b.t === 'ul') return `<ul>${b.items.map((it) => listItem(it.text)).join('')}</ul>`
  if (b.t === 'ol') return `<ol>${b.items.map((it) => `<li value="${it.n}">${rich(it.text)}</li>`).join('')}</ol>`
  if (b.t === 'code') return `<pre class="code">${esc(dedent(b.lines))}</pre>`
  return paragraph(b.text)
}
function prose(v, cls = '') {
  const html = blocksOf(v).map(blockHtml).join('')
  return html ? `<div class="prose${cls ? ` ${cls}` : ''}">${html}</div>` : ''
}

// A long text shows its opening; the rest of the same text is one press away. Nothing is cut or reworded,
// so a reader who wants only the outline is not made to scroll past the detail.
const LONG_TEXT = 160   // words: a text this long or shorter is shown whole
const LEAD_TEXT = 60    // words: the opening runs to the end of the block that reaches this
const wordsIn = (b) => (b.t === 'p' ? b.text : b.t === 'code' ? b.lines.join(' ') : b.items.map((it) => it.text).join(' ')).split(/\s+/).filter(Boolean).length
function proseFold(v, cls = '') {
  const blocks = blocksOf(v)
  const total = blocks.reduce((n, b) => n + wordsIn(b), 0)
  let lead = 0
  let shown = 0
  while (lead < blocks.length && shown < LEAD_TEXT) shown += wordsIn(blocks[lead++])
  if (total <= LONG_TEXT || lead >= blocks.length) return prose(v, cls)
  const rest = blocks.slice(lead).map(blockHtml).join('')
  return `<div class="prose${cls ? ` ${cls}` : ''}">${blocks.slice(0, lead).map(blockHtml).join('')}<details class="more"><summary>Read the rest <span class="count">${fmtNum(total - shown)} more words</span></summary><div class="prose">${rest}</div></details></div>`
}

// The one line a closed part shows under its title: the first sentence of its text, cut at a word.
function gistOf(v, max = 150) {
  const line = txt(v).split('\n').map((l) => l.replace(/^\s*(?:[-*•]|\d{1,2}[.)])\s+/, '').trim()).find(Boolean) || ''
  const end = line.search(/[.!?](?=\s+[A-Z(`"]|$)/)
  let s = end >= 0 ? line.slice(0, end + 1) : line
  if (s.length > max) s = `${s.slice(0, max).replace(/\s+\S*$/, '')}…`
  // A cut must not leave half of a `code` pair behind.
  return (s.split('`').length - 1) % 2 ? s.replace(/`([^`]*)$/, '$1') : s
}
const gistHtml = (g) => (txt(g).trim() ? `<span class="gist">${inline(gistOf(g))}</span>` : '')

// A long identifier (a test name, a path) may break after "_" , "/" or ".", never in the middle of a word.
const ident = (v) => txt(v).split(/(?<=[_/.])/).map(esc).join('<wbr>')

// ── layout pieces ───────────────────────────────────────────────────────────
// A section the contents list can jump to. Ids are counters, never data.
const TOGGLE = '<button type="button" class="linkbtn toggle-all">Open all</button>'
const countHtml = (count, tone = '') => (count === null || count === undefined || count === ''
  ? ''
  : ` <span class="${tone ? `badge ${tone}` : 'count'}">${esc(count)}</span>`)
function sect(ctx, title, body, { count = null, cls = 'grp', toggle = false, id = '', live = '' } = {}) {
  const at = ctx.toc.length
  const row = { id: id || `s${at + 1}`, title, count, sub: false, live }
  ctx.toc.push(row)
  const html = typeof body === 'function' ? body() : body
  if (!html) { ctx.toc.splice(at, 1); return '' }
  return `<section class="${cls}" id="${row.id}"><div class="sh"><h2>${esc(title)}${countHtml(count)}</h2>${toggle ? TOGGLE : ''}</div>${html}</section>`
}

// The page is an outline first. Every part below the summary is a fold: closed, it shows its title, its
// count and one line of its text; open, it shows everything. A reader opens what they want to check, and
// "Open all" opens the lot. A fold is a <details>, so it works with no script and find-in-page opens it.
const foldRow = ({ id = '', title, count = null, tone = '', gist = '', open = false, body, tail = '' }) =>
  `<details class="blk"${id ? ` id="${id}"` : ''}${open ? ' open' : ''}><summary><h3>${esc(title)}${countHtml(count, tone)}</h3>${gistHtml(gist)}</summary><div class="fb">${body}</div>${tail}</details>`

// An overview block. It takes a comment unless its rows already do (assumptions, findings). `tone` paints
// the count when the block lists things the reader must look at.
const blockKey = (title) => title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
function block(ctx, title, body, { count = null, comment = true, open = false, gist = '', tone = '', area = 'Overview', anchor = '' } = {}) {
  if (!body) return ''
  const ref = `${blockKey(area)}:${blockKey(title)}`
  if (comment) ctx.blocks.push({ ref, title, area })
  const id = anchor || `s${ctx.toc.length + 1}`
  ctx.toc.push({ id, title, count, sub: true })
  return foldRow({ id, title, count, tone, gist, open, body, tail: comment ? slot(ctx, ctx.refs.blocks.get(ref)) : '' })
}

// A box that takes a comment, as a fold. `head` is its title and badges; the comment slot is a direct child,
// so it shows only when the box is open and a phrase inside the box finds it by walking up.
const item = (ctx, id, head, body, { gist = '', open = false, cls = '', anchor = '', n = null } = {}) =>
  `<details class="item${cls ? ` ${cls}` : ''}"${anchor ? ` id="${anchor}"` : ''}${n === null ? '' : ` data-d="${n}"`}${open ? ' open' : ''}><summary><div class="ih">${head}</div>${gistHtml(gist)}</summary><div class="fb">${body}</div>${slot(ctx, id)}</details>`

// A labelled part inside a box, for the detail most readers skip.
const subFold = (label, count, html, open = false) => (html
  ? `<details class="sub"${open ? ' open' : ''}><summary><span class="k">${esc(label)}</span>${countHtml(count)}</summary><div class="sb">${html}</div></details>`
  : '')

// The numbers a reader wants before reading anything: how much there is, and of what. A zero is left out.
const facts = (rows) => {
  const shown = rows.filter(([value]) => value !== null && value !== undefined && value !== '' && value !== 0)
  return shown.length ? `<dl class="facts">${shown.map(([value, label, extra = '']) => `<div class="fact"><dt>${esc(label)}</dt><dd>${esc(typeof value === 'number' ? fmtNum(value) : value)}${extra}</dd></div>`).join('')}</dl>` : ''
}

// A label and its text, side by side when there is room.
const field = (label, v) => (txt(v).trim() ? `<div class="kv"><div class="k">${esc(label)}</div>${prose(v, 'v')}</div>` : '')
const fieldHtml = (label, html) => (html ? `<div class="kv"><div class="k">${esc(label)}</div><div class="v">${html}</div></div>` : '')
const ul = (list, cls = '') => (list.length ? `<ul${cls ? ` class="${cls}"` : ''}>${list.map(listItem).join('')}</ul>` : '')
const bullets = (list) => (strs(list).length ? `<div class="prose">${ul(strs(list))}</div>` : '')
const codes = (list) => (strs(list).length ? `<ul class="codes">${strs(list).map((x) => `<li><code>${ident(x)}</code></li>`).join('')}</ul>` : '')
const fieldList = (label, list) => fieldHtml(label, bullets(list))
const codeList = (label, list) => fieldHtml(label, codes(list))

// What a wide table of sentences becomes: one record per row, a title with its badges, then labelled text.
// Tables stay for short cells only (numbers, names).
const rec = (title, badges, body) => `<div class="rec"><div class="ih"><h4>${title}</h4>${badges || ''}</div>${body || ''}</div>`
const recs = (list) => (list.length ? `<div class="recs">${list.join('')}</div>` : '')
// Two short-to-long columns kept as a pair: the left names the case, the right says what happens.
const pairs = (rows, head = null) => (rows.length
  ? `<div class="pairs">${head ? `<div class="pair ph"><div class="k">${esc(head[0])}</div><div class="k">${esc(head[1])}</div></div>` : ''}${rows.map(([a, b]) => `<div class="pair"><div class="pk">${inline(a)}</div>${prose(b, 'pv') || '<div class="pv"></div>'}</div>`).join('')}</div>`
  : '')
function table(head, rows, numeric = [], wrap = '') {
  if (!rows.length) return ''
  const cls = (i) => (numeric.includes(i) ? ' class="num"' : '')
  const th = head.map((h, i) => `<th${cls(i)}>${esc(h)}</th>`).join('')
  // Cells arrive as escaped HTML from the caller, so badges can sit in a cell.
  const tr = rows.map((r) => `<tr>${r.map((c, i) => `<td${cls(i)}>${c}</td>`).join('')}</tr>`).join('')
  return `<div class="tw${wrap ? ` ${wrap}` : ''}"><table><thead><tr>${th}</tr></thead><tbody>${tr}</tbody></table></div>`
}

// ── diagrams ────────────────────────────────────────────────────────────────
// Every review opens with a picture. An agent writes the picture as data — parts, and labelled arrows
// between them — and this draws it as inline SVG: no library, so it also opens from a local file with no
// network. Four kinds: `flow` (who calls or depends on whom), `sequence` (requests in time order), `state`
// (a lifecycle) and `entity` (records and their keys). Positions depend only on the parts and arrows, never
// on which choice is being looked at, so a reader who switches between choices sees the same picture with
// one interaction changed. Text goes into elements, never into attributes; parts point at their data by number.
const DG_KINDS = ['flow', 'sequence', 'state', 'entity']
const DG_MAX_NODES = 48
const DG_MAX_EDGES = 96
const DG_ROW = 4   // parts side by side before a derived picture starts a new row
const DG = { w: 176, gapX: 30, gapY: 46, gapYLabelled: 100, line: 15, pad: 10, margin: 12, char: 6.1 }

function diagramOf(raw) {
  const g = obj(raw)
  const nodes = []
  const byId = new Map()
  const addNode = (id, n) => {
    byId.set(id, nodes.length)
    nodes.push({
      label: txt(n.label).trim() || id, group: txt(n.group).trim(), note: txt(n.note).trim(),
      change: CHANGE_TONES[txt(n.change)] ? txt(n.change) : '', files: strs(n.files), fields: strs(n.fields),
      rank: Number.isInteger(num(n.rank)) ? num(n.rank) : null, links: [],
    })
  }
  for (const n of arr(g.nodes).map(obj)) {
    const id = txt(n.id).trim() || txt(n.label).trim()
    if (id && !byId.has(id)) addNode(id, n)
  }
  const edges = []
  for (const e of arr(g.edges).map(obj)) {
    const a = txt(e.from).trim()
    const b = txt(e.to).trim()
    if (!a || !b) continue
    for (const id of [a, b]) if (!byId.has(id)) addNode(id, {})   // an arrow may name a part nobody listed
    const choice = num(e.choice)
    edges.push({ from: byId.get(a), to: byId.get(b), label: txt(e.label).trim(), choice: Number.isInteger(choice) && choice > 0 ? choice : 0 })
  }
  if (!nodes.length) return null
  const dropped = Math.max(0, nodes.length - DG_MAX_NODES) + Math.max(0, edges.length - DG_MAX_EDGES)
  const kept = nodes.slice(0, DG_MAX_NODES)
  return {
    kind: DG_KINDS.includes(txt(g.kind)) ? txt(g.kind) : 'flow',
    title: txt(g.title).trim(), caption: txt(g.caption).trim(), derived: g.derived === true,
    nodes: kept, edges: edges.filter((e) => e.from < kept.length && e.to < kept.length).slice(0, DG_MAX_EDGES), dropped,
  }
}

// Words onto lines of at most `max` characters. A long identifier breaks where it must; what does not fit
// in `limit` lines ends with "…" (the whole text is still in the part's note and its detail panel).
function wrapLines(s, max, limit) {
  const lines = []
  let cur = ''
  for (let w of txt(s).split(/\s+/).filter(Boolean)) {
    while (w.length > max) {
      if (cur) { lines.push(cur); cur = '' }
      // A name breaks after a separator or before a capital when that leaves a useful piece; else where it must.
      const head = w.slice(0, max)
      let cut = Math.max(head.lastIndexOf('_'), head.lastIndexOf('/'), head.lastIndexOf('.'), head.lastIndexOf('-')) + 1
      for (const m of head.matchAll(/[a-z0-9](?=[A-Z])/g)) cut = Math.max(cut, m.index + 1)
      if (cut < max / 2) cut = max
      lines.push(w.slice(0, cut))
      w = w.slice(cut)
    }
    if (!cur) cur = w
    else if (cur.length + 1 + w.length <= max) cur += ` ${w}`
    else { lines.push(cur); cur = w }
  }
  if (cur) lines.push(cur)
  if (lines.length <= limit) return lines
  const kept = lines.slice(0, limit)
  kept[limit - 1] = `${kept[limit - 1].slice(0, max - 1)}…`
  return kept
}

const r1 = (n) => Math.round(n * 10) / 10
const CHOICE_LETTERS = 'ABCDEFGH'
// An arrow that belongs to one choice says so in words, so the picture reads without the script and without color.
const edgeText = (e) => `${e.choice ? `[${CHOICE_LETTERS[e.choice - 1] || e.choice}] ` : ''}${e.label}`.trim()

// Layers, top to bottom: a part sits below everything that points at it. An arrow that would close a
// circle is turned round for the layering only and still drawn the way it points.
function layerGraph(g) {
  const n = g.nodes.length
  const pairs = g.edges.map((e, i) => ({ i, a: e.from, b: e.to })).filter((p) => p.a !== p.b)
  const out = Array.from({ length: n }, () => [])
  pairs.forEach((p) => out[p.a].push(p))
  const seen = new Array(n).fill(0)
  const visit = (u) => {
    seen[u] = 1
    for (const p of out[u]) {
      if (seen[p.b] === 1) p.back = true
      else if (seen[p.b] === 0) visit(p.b)
    }
    seen[u] = 2
  }
  for (let u = 0; u < n; u++) if (!seen[u]) visit(u)

  let layer = new Array(n).fill(0)
  if (g.nodes.every((x) => x.rank !== null)) {
    const ranks = [...new Set(g.nodes.map((x) => x.rank))].sort((a, b) => a - b)
    layer = g.nodes.map((x) => ranks.indexOf(x.rank))
  } else {
    // Longest path. At most n rounds; a round that changes nothing ends it.
    for (let round = 0, moved = true; moved && round <= n; round++) {
      moved = false
      for (const p of pairs) {
        const [a, b] = p.back ? [p.b, p.a] : [p.a, p.b]
        if (layer[b] < layer[a] + 1) { layer[b] = layer[a] + 1; moved = true }
      }
    }
    // A part joined to nothing goes below the rest, four to a row, so it never makes one very wide row.
    const joined = new Set(pairs.flatMap((p) => [p.a, p.b]))
    const first = joined.size ? Math.max(...layer) + 1 : 0
    g.nodes.map((_, v) => v).filter((v) => !joined.has(v)).forEach((v, k) => { layer[v] = first + Math.floor(k / DG_ROW) })
  }
  return { layer, pairs }
}

function layoutGraph(g) {
  const n = g.nodes.length
  const { layer, pairs } = layerGraph(g)
  const labelled = g.edges.some((e) => edgeText(e))

  // Sizes. A part is one fixed width; its height follows its text.
  const boxes = g.nodes.map((x) => {
    const tag = [x.group, x.change].filter(Boolean).join(' · ')
    const lines = wrapLines(x.label, 22, 3)
    const fields = x.fields.slice(0, 6).map((f) => wrapLines(f, 24, 1)[0])
    if (x.fields.length > 6) fields.push(`+ ${x.fields.length - 6} more`)
    const h = DG.pad * 2 + (tag ? 14 : 0) + lines.length * DG.line + (fields.length ? 6 + fields.length * 13 : 0)
    return { w: DG.w, h, tag: wrapLines(tag, 23, 1)[0] || '', lines, fields }
  })

  // An arrow across more than one layer gets a waypoint in each layer it crosses, so it bends round the parts.
  const rows = []
  const place = (l, v) => { (rows[l] = rows[l] || []).push(v) }
  for (let v = 0; v < n; v++) place(layer[v], v)
  const size = [...boxes]
  const chains = []
  for (const p of pairs) {
    const [top, bottom] = layer[p.a] <= layer[p.b] ? [p.a, p.b] : [p.b, p.a]
    if (layer[top] === layer[bottom]) { chains.push({ i: p.i, flat: true, path: [p.a, p.b] }); continue }
    const path = [top]
    for (let l = layer[top] + 1; l < layer[bottom]; l++) {
      const v = size.length
      size.push({ w: 8, h: 0 })
      layer[v] = l
      place(l, v)
      path.push(v)
    }
    path.push(bottom)
    chains.push({ i: p.i, path, down: top === p.a })
  }
  for (let l = 0; l < rows.length; l++) rows[l] = rows[l] || []

  const up = size.map(() => [])
  const down = size.map(() => [])
  for (const c of chains) {
    if (c.flat) continue
    for (let k = 0; k + 1 < c.path.length; k++) { down[c.path[k]].push(c.path[k + 1]); up[c.path[k + 1]].push(c.path[k]) }
  }

  // Order inside a layer: next to what each part is joined to, so fewer arrows cross.
  const pos = size.map(() => 0)
  const index = () => rows.forEach((row) => row.forEach((v, k) => { pos[v] = k }))
  index()
  const sortBy = (row, near) => {
    const key = new Map(row.map((v) => [v, near[v].length ? near[v].reduce((s, u) => s + pos[u], 0) / near[v].length : pos[v]]))
    row.sort((a, b) => key.get(a) - key.get(b) || pos[a] - pos[b])
  }
  for (let sweep = 0; sweep < 4; sweep++) {
    for (let l = 1; l < rows.length; l++) { sortBy(rows[l], up); index() }
    for (let l = rows.length - 2; l >= 0; l--) { sortBy(rows[l], down); index() }
  }

  // Across: each layer packed and centred, then each part pulled toward what it is joined to. The pull is
  // the mean of a push from the left and a push from the right, which keeps both the order and the gaps.
  const cx = size.map(() => 0)
  const widthOf = (row) => row.reduce((s, v) => s + size[v].w, 0) + DG.gapX * Math.max(0, row.length - 1)
  const widest = Math.max(...rows.map(widthOf))
  for (const row of rows) {
    let x = (widest - widthOf(row)) / 2
    for (const v of row) { cx[v] = x + size[v].w / 2; x += size[v].w + DG.gapX }
  }
  const sep = (a, b) => (size[a].w + size[b].w) / 2 + DG.gapX
  const pull = (row, near) => {
    const want = row.map((v) => (near[v].length ? near[v].reduce((s, u) => s + cx[u], 0) / near[v].length : cx[v]))
    const fromLeft = []
    row.forEach((v, k) => { fromLeft[k] = k ? Math.max(want[k], fromLeft[k - 1] + sep(row[k - 1], v)) : want[k] })
    const fromRight = []
    for (let k = row.length - 1; k >= 0; k--) fromRight[k] = k === row.length - 1 ? want[k] : Math.min(want[k], fromRight[k + 1] - sep(row[k], row[k + 1]))
    row.forEach((v, k) => { cx[v] = (fromLeft[k] + fromRight[k]) / 2 })
  }
  for (let sweep = 0; sweep < 2; sweep++) {
    for (let l = 1; l < rows.length; l++) pull(rows[l], up)
    for (let l = rows.length - 2; l >= 0; l--) pull(rows[l], down)
  }

  // Down: one row per layer, as tall as its tallest part.
  const gapY = labelled ? DG.gapYLabelled : DG.gapY
  const rowTop = []
  const rowH = rows.map((row) => Math.max(0, ...row.map((v) => size[v].h)))
  rows.forEach((_, l) => { rowTop[l] = l ? rowTop[l - 1] + rowH[l - 1] + gapY : 0 })
  const top = size.map((s, v) => rowTop[layer[v]] + (rowH[layer[v]] - s.h) / 2)

  // Where each arrow meets a part: spread along the edge it enters, in the order of where it comes from.
  const ports = size.map(() => ({ top: [], bottom: [] }))
  for (const c of chains) {
    if (c.flat) continue
    const last = c.path.length - 1
    ports[c.path[0]].bottom.push({ c, toward: c.path[1], end: 0 })
    ports[c.path[last]].top.push({ c, toward: c.path[last - 1], end: 1 })
  }
  for (let v = 0; v < n; v++) {
    for (const side of ['top', 'bottom']) {
      const list = ports[v][side].sort((a, b) => cx[a.toward] - cx[b.toward])
      list.forEach((p, k) => {
        const x = cx[v] - size[v].w / 2 + (size[v].w * (k + 1)) / (list.length + 1)
        p.c[p.end ? 'endAt' : 'startAt'] = [x, side === 'top' ? top[v] : top[v] + size[v].h]
      })
    }
  }

  // Shift everything so the leftmost thing sits at the margin; self-arrows and flat arcs need room too.
  const loops = g.edges.filter((e) => e.from === e.to)
  let minX = Math.min(...size.map((s, v) => cx[v] - s.w / 2))
  let maxX = Math.max(...size.map((s, v) => cx[v] + s.w / 2)) + (loops.length ? 40 + Math.max(...loops.map((e) => wrapLines(edgeText(e), 22, 2).reduce((m, t) => Math.max(m, t.length), 0))) * DG.char : 0)
  const dx = DG.margin - minX
  const X = (x) => r1(x + dx)
  const Y = (y) => r1(y + DG.margin)

  const curve = (pts) => pts.slice(1).reduce((d, [x2, y2], k) => {
    const [x1, y1] = pts[k]
    const ym = (y1 + y2) / 2
    return `${d} C ${X(x1)} ${Y(ym)} ${X(x2)} ${Y(ym)} ${X(x2)} ${Y(y2)}`
  }, `M ${X(pts[0][0])} ${Y(pts[0][1])}`)
  const bezier = ([x1, y1], [x2, y2], t) => {
    const ym = (y1 + y2) / 2
    const u = 1 - t
    return [u * u * u * x1 + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x2, u * u * u * y1 + 3 * u * u * t * ym + 3 * u * t * t * ym + t * t * t * y2]
  }
  // A label must not cover a part or another label. Parts are in the way from the start.
  const placed = boxes.map((b, v) => ({ x: cx[v] - b.w / 2, y: top[v], w: b.w, h: b.h }))
  const labelAt = (text, seg, from) => {
    const lines = wrapLines(text, 20, 3)
    if (!lines.length) return null
    const w = Math.max(...lines.map((t) => t.length)) * DG.char + 10
    const h = lines.length * 13 + 4
    let best = null
    // The label sits on the half of the arrow nearest its source; it moves along the arrow to miss another label.
    const spots = [0.4, 0.28, 0.52, 0.18, 0.64, 0.76, 0.1, 0.88]
    for (const t of from ? spots : spots.map((s) => 1 - s)) {
      const [x, y] = bezier(seg[0], seg[1], t)
      const box = { x: x - w / 2, y: y - h / 2, w, h }
      const hit = placed.some((p) => box.x < p.x + p.w + 4 && p.x < box.x + box.w + 4 && box.y < p.y + p.h + 2 && p.y < box.y + box.h + 2)
      if (!best) best = box
      if (!hit) { best = box; break }
    }
    placed.push(best)
    minX = Math.min(minX, best.x)
    maxX = Math.max(maxX, best.x + best.w)
    return { x: best.x + best.w / 2, y: best.y, w, h, lines }
  }

  const edges = []
  for (const c of chains) {
    const e = g.edges[c.i]
    if (c.flat) {
      const [a, b] = c.path
      const y = Math.max(top[a] + size[a].h, top[b] + size[b].h)
      const dip = y + 26
      const pa = [cx[a], top[a] + size[a].h]
      const pb = [cx[b], top[b] + size[b].h]
      edges.push({ i: c.i, d: `M ${X(pa[0])} ${Y(pa[1])} C ${X(pa[0])} ${Y(dip)} ${X(pb[0])} ${Y(dip)} ${X(pb[0])} ${Y(pb[1])}`, head: [pb[0], pb[1], 'up'], label: labelAt(edgeText(e), [[(pa[0] + pb[0]) / 2, dip - 6], [(pa[0] + pb[0]) / 2, dip - 6]], true) })
      continue
    }
    const pts = c.path.map((v, k) => (k === 0 ? c.startAt : k === c.path.length - 1 ? c.endAt : [cx[v], top[v]]))
    const lastSeg = pts.length - 1
    const seg = c.down ? [pts[0], pts[1]] : [pts[lastSeg - 1], pts[lastSeg]]
    edges.push({ i: c.i, d: curve(pts), head: c.down ? [...pts[lastSeg], 'down'] : [...pts[0], 'up'], label: labelAt(edgeText(e), seg, c.down) })
  }
  for (const e of loops) {
    const v = e.from
    const x = cx[v] + size[v].w / 2
    const y1 = top[v] + size[v].h * 0.3
    const y2 = top[v] + size[v].h * 0.7
    const lines = wrapLines(edgeText(e), 22, 2)
    const w = Math.max(0, ...lines.map((t) => t.length)) * DG.char + 10
    edges.push({ i: g.edges.indexOf(e), d: `M ${X(x)} ${Y(y1)} C ${X(x + 30)} ${Y(y1 - 8)} ${X(x + 30)} ${Y(y2 + 8)} ${X(x)} ${Y(y2)}`, head: [x, y2, 'left'], label: lines.length ? { x: x + 34 + w / 2, y: (y1 + y2) / 2 - (lines.length * 13 + 4) / 2, w, h: lines.length * 13 + 4, lines } : null })
  }

  // Labels may reach past the parts on either side; widen the frame to hold them.
  const shift = Math.max(0, DG.margin - (minX + dx))
  const height = rowTop[rows.length - 1] + rowH[rows.length - 1] + DG.margin * 2 + (chains.some((c) => c.flat) ? 30 : 0)
  return {
    shift, width: r1(maxX + dx + shift + DG.margin), height: r1(height),
    nodes: boxes.map((b, v) => ({ ...b, x: X(cx[v] - b.w / 2), y: Y(top[v]) })),
    edges: edges.map((e) => ({ ...e, head: [X(e.head[0]), Y(e.head[1]), e.head[2]], label: e.label ? { ...e.label, x: X(e.label.x), y: Y(e.label.y) } : null })),
  }
}

// Requests in time order: one column per actor, one row per message, numbered.
function layoutSequence(g) {
  const col = g.nodes.length > 4 ? 164 : 190
  const heads = g.nodes.map((x) => wrapLines(x.label, Math.floor((col - 34) / DG.char), 2))
  const headH = DG.pad * 2 + Math.max(...heads.map((l) => l.length)) * DG.line
  const cx = g.nodes.map((_, i) => DG.margin + col / 2 + i * col)
  let y = DG.margin + headH + 12
  const edges = []
  let right = DG.margin + col * g.nodes.length
  g.edges.forEach((e, i) => {
    const self = e.from === e.to
    const span = Math.max(1, Math.abs(e.to - e.from))
    const text = `${i + 1}. ${edgeText(e)}`.trim()
    const lines = wrapLines(text, Math.max(20, Math.floor((span * col - 24) / DG.char)), 2)
    y += 16 + lines.length * 13
    const w = Math.max(...lines.map((t) => t.length)) * DG.char + 8
    if (self) {
      const x = cx[e.from]
      edges.push({ i, d: `M ${r1(x)} ${r1(y - 8)} C ${r1(x + 34)} ${r1(y - 8)} ${r1(x + 34)} ${r1(y + 10)} ${r1(x)} ${r1(y + 10)}`, head: [r1(x), r1(y + 10), 'left'], label: { x: r1(x + 42 + w / 2), y: r1(y - 8 - (lines.length - 1) * 6.5), w, h: lines.length * 13 + 2, lines } })
      right = Math.max(right, x + 46 + w)
      y += 12
    } else {
      const [x1, x2] = [cx[e.from], cx[e.to]]
      edges.push({ i, d: `M ${r1(x1)} ${r1(y)} L ${r1(x2)} ${r1(y)}`, head: [r1(x2), r1(y), x2 > x1 ? 'right' : 'left'], label: { x: r1((x1 + x2) / 2), y: r1(y - 5 - lines.length * 13), w, h: lines.length * 13 + 2, lines } })
    }
  })
  const bottom = y + 22
  return {
    shift: 0, width: r1(right + DG.margin), height: r1(bottom + DG.margin),
    nodes: g.nodes.map((x, i) => ({ w: col - 30, h: headH, tag: '', lines: heads[i], fields: [], x: r1(cx[i] - (col - 30) / 2), y: DG.margin, life: [r1(cx[i]), r1(DG.margin + headH), r1(bottom)] })),
    edges,
  }
}

const HEADS = { down: [[0, 0], [-4.5, -9], [4.5, -9]], up: [[0, 0], [-4.5, 9], [4.5, 9]], right: [[0, 0], [-9, -4.5], [-9, 4.5]], left: [[0, 0], [9, -4.5], [9, 4.5]] }
const svgLines = (lines, x, y, cls, step) => `<text class="${cls}" x="${r1(x)}" y="${r1(y)}" text-anchor="middle">${lines.map((t, k) => `<tspan x="${r1(x)}" dy="${k ? step : 0}">${esc(t)}</tspan>`).join('')}</text>`

// One diagram: the picture, its caption, and a panel the script fills when a part is picked. `g` comes
// from diagramOf. `ctx.diagrams` collects what the script needs to say about each part; the figure names
// its entry by number.
function diagramFig(ctx, g, { cls = '' } = {}) {
  if (!g) return ''
  const L = g.kind === 'sequence' ? layoutSequence(g) : layoutGraph(g)
  const nodes = L.nodes.map((b, v) => {
    const mid = b.x + b.w / 2
    let y = b.y + DG.pad + 11
    let text = ''
    if (b.tag) { text += `<text class="dk" x="${r1(mid)}" y="${r1(y)}" text-anchor="middle">${esc(b.tag)}</text>`; y += 14 }
    text += svgLines(b.lines, mid, y, 'dx', DG.line)
    y += b.lines.length * DG.line + 4
    if (b.fields.length) {
      text += `<line class="dr" x1="${r1(b.x)}" y1="${r1(y - 9)}" x2="${r1(b.x + b.w)}" y2="${r1(y - 9)}"/>`
      text += b.fields.map((f, k) => `<text class="df" x="${r1(b.x + 9)}" y="${r1(y + 4 + k * 13)}">${esc(f)}</text>`).join('')
    }
    const life = b.life ? `<line class="dlife" x1="${b.life[0]}" y1="${b.life[1]}" x2="${b.life[0]}" y2="${b.life[2]}"/>` : ''
    const n = g.nodes[v]
    const said = [n.label, n.note].filter(Boolean).join(' — ')
    return `<g class="dn${n.change ? ` ${n.change}` : ''}${n.hit ? ' hit' : ''}" data-n="${v}" tabindex="0" role="button"><title>${esc(said)}</title>${life}<rect x="${r1(b.x)}" y="${b.y}" width="${b.w}" height="${b.h}" rx="7"/>${text}</g>`
  }).join('')
  const edges = L.edges.map((e) => {
    const [hx, hy, dir] = e.head
    const head = HEADS[dir].map(([ax, ay]) => `${r1(hx + ax)},${r1(hy + ay)}`).join(' ')
    const lab = e.label
      ? `<rect class="dlb" x="${r1(e.label.x - e.label.w / 2)}" y="${r1(e.label.y)}" width="${r1(e.label.w)}" height="${r1(e.label.h)}" rx="3"/>${svgLines(e.label.lines, e.label.x, e.label.y + 12, 'dl', 13)}`
      : ''
    const choice = g.edges[e.i].choice
    return `<g class="de${choice ? ' opt' : ''}" data-e="${e.i}"${choice ? ` data-c="${choice}"` : ''}><path d="${e.d}"/><polygon points="${head}"/>${lab}</g>`
  }).join('')
  const k = ctx.diagrams.length
  ctx.diagrams.push({
    nodes: g.nodes.map((n) => ({ label: n.label, note: n.note, tag: [n.group, n.change].filter(Boolean).join(' · '), links: n.links })),
    edges: g.edges.map((e) => ({ from: e.from, to: e.to, label: e.label, choice: e.choice })),
  })
  const kindWord = { flow: 'Diagram', sequence: 'Sequence', state: 'States', entity: 'Records' }[g.kind]
  const more = g.dropped ? `<p class="muted">${esc(`${g.dropped} more parts or arrows are not drawn.`)}</p>` : ''
  return `<figure class="dg${cls ? ` ${cls}` : ''}" data-dg="${k}">${g.title ? `<div class="k">${esc(`${kindWord} · ${g.title}`)}</div>` : ''}<div class="dgw"><svg class="dgs" role="img" width="${L.width}" height="${L.height}" viewBox="0 0 ${L.width} ${L.height}"><title>${esc(g.title || kindWord)}</title><g transform="translate(${r1(L.shift)} 0)">${edges}${nodes}</g></svg></div>${g.caption ? `<figcaption>${inline(g.caption)}</figcaption>` : ''}${more}<p class="dgc dyn" aria-live="polite"></p><p class="dgh">Press a part to see what it is joined to.</p><div class="dgi" aria-live="polite"></div></figure>`
}

// ── decisions ───────────────────────────────────────────────────────────────
// A review asks for one engineering decision at a time. Decisions come from three places: the ones the
// Architect asks (`review.decisions`), every place where the plan and the agreed design contract say
// different things, and the answers the plan was written on that nobody confirmed. All three become the
// same card, in order of consequence, and each card says what kind of statement it is: a contradiction, a
// decision that is needed, a proposed decision, a working assumption, or one that is already decided.
const DECISION_KINDS = {
  stale: ['Needs another look', 'warn'], contradiction: ['Contradiction', 'bad'], needed: ['Needs decision', 'warn'],
  proposed: ['Proposed decision', ''], assumption: ['Working assumption', ''], decided: ['Decided', 'ok'],
}
const DECISION_ORDER = Object.keys(DECISION_KINDS)
const NEEDS_ANSWER = ['stale', 'contradiction', 'needed']
const reviewOf = (kind, d) => obj(obj(kind === 'design' ? obj(d).design : kind === 'plan' ? obj(d).plan : null).review)

function decisionsOf(kind, data) {
  const d = obj(data)
  const out = []
  arr(reviewOf(kind, d).decisions).map(obj).forEach((q, i) => {
    const question = txt(q.question).trim()
    if (!question) return
    const answer = txt(q.answer).trim()
    const invalidated = txt(q.invalidated).trim()
    const raw = arr(q.choices).map(obj).filter((c) => txt(c.label).trim()).slice(0, CHOICE_LETTERS.length)
    // The choice the document is written on: the one decided earlier, else the first recommended one.
    const planned = answer ? raw.findIndex((c) => txt(c.label).trim() === answer) : raw.findIndex((c) => c.recommended === true)
    const type = invalidated ? 'stale' : answer ? 'decided' : txt(q.kind) === 'contradiction' ? 'contradiction' : txt(q.kind) === 'assumption' ? 'assumption' : q.needsDecision === true ? 'needed' : 'proposed'
    out.push({
      id: `decision:${i + 1}`, n: i + 1, type, question, answer, invalidated,
      why: txt(q.why), example: txt(q.example), recommendation: txt(q.recommendation), diagram: q.diagram,
      choices: raw.map((c, j) => ({ label: txt(c.label).trim(), consequence: txt(c.consequence).trim(), recommended: c.recommended === true, planned: j === planned })),
      sources: arr(q.sources).map(obj).map((s) => [txt(s.where).trim() || 'Source', txt(s.says)]).filter(([, says]) => says.trim()),
      affects: strs(q.affects),
    })
  })
  if (kind === 'plan') {
    arr(obj(d.gate).contractDifferences).map(obj).forEach((x, i) => out.push({
      id: `difference:${i + 1}`, n: null, type: 'contradiction', answer: '', invalidated: '',
      question: `Plan or design contract: ${txt(x.item).trim() || 'one part differs'}`,
      why: txt(x.soWhat), example: '', recommendation: '', diagram: null,
      choices: [
        { label: 'Keep the plan', consequence: txt(x.plan).trim(), recommended: false, planned: true },
        { label: 'Keep the design contract', consequence: txt(x.contract).trim(), recommended: false, planned: false },
      ],
      sources: [], affects: [],
    }))
    assumptionsOf(d).forEach((a, i) => out.push({
      id: `assumption:${i + 1}`, n: null, type: 'assumption', answer: '', invalidated: '',
      question: txt(a.question).trim() || 'untitled', why: txt(a.why), example: '', recommendation: '', diagram: null,
      choices: txt(a.recommended).trim() ? [{ label: 'Keep the answer the plan uses', consequence: txt(a.recommended).trim(), recommended: true, planned: true }] : [],
      sources: [], affects: [],
    }))
  }
  return out
    .map((q, i) => ({ ...q, needed: NEEDS_ANSWER.includes(q.type), at: i }))
    .sort((a, b) => DECISION_ORDER.indexOf(a.type) - DECISION_ORDER.indexOf(b.type) || a.at - b.at)
}

// Does the plan build the design the reader agreed? `none`: there is no design. `unchecked`: the check did
// not run, and that is not agreement. The page and the summary both say this, so they read it in one place.
function contractState(data) {
  const d = obj(data)
  const gate = obj(d.gate)
  if (!d.design || typeof d.design !== 'object') return { state: 'none', diffs: [] }
  if (!Array.isArray(gate.contractDifferences) || strs(gate.agentFailures).includes('check-contract')) return { state: 'unchecked', diffs: [] }
  const diffs = arr(gate.contractDifferences).map(obj)
  return { state: diffs.length ? 'differs' : 'agrees', diffs }
}

// What the page script and the payload need to know about each decision. `planned` marks the choice the
// document is already written on: saving that one asks for no change.
const decisionMeta = (kind, d) => decisionsOf(kind, d).map((q) => ({
  id: q.id, label: `${DECISION_KINDS[q.type][0]} · ${q.question}`, needed: q.needed,
  choices: q.choices.map((c) => ({ label: c.label, planned: c.planned })),
}))

const kindTag = (type) => {
  const [word, tone] = DECISION_KINDS[type]
  return tone ? badge(word, tone) : `<span class="tag">${esc(word)}</span>`
}

// One decision screen: the question, why it matters, a concrete example, the choices, a picture that shows
// what each choice changes, the recommendation, and the supporting detail folded away. Picking a choice
// only previews it; "Save decision" records it. Every word the script writes later goes in a `dyn` element.
function decisionCard(ctx, q, k, docWord, touched) {
  const letter = (j) => CHOICE_LETTERS[j]
  const choices = q.choices.map((c, j) => `<label class="choice"><input type="radio" name="d${k}" data-c="${j + 1}"><span class="cx"><span class="cl"><span class="cn">${letter(j)}</span> ${inline(c.label)}${c.recommended ? ' <span class="tag">Recommended</span>' : ''}</span>${c.consequence ? `<span class="cc">${inline(c.consequence)}</span>` : ''}</span></label>`).join('')
  const planned = q.choices.findIndex((c) => c.planned)
  const plannedLine = !q.choices.length ? ''
    : planned >= 0 ? `<p class="muted">${esc(`The ${docWord} is written on choice ${letter(planned)}. Saving another choice asks for a revision.`)}</p>`
      : `<p class="muted">${esc(`The ${docWord} is not written on any of these choices yet.`)}</p>`
  const passages = pairs(q.sources, ['Where', 'What it says'])
  const support = `${q.type === 'contradiction' ? '' : passages}${fieldList('Affects', q.affects)}`
  const head = `<h3>${inline(q.question)}</h3>${kindTag(q.type)}${touched ? '<span class="tag chg">Changed since your review</span>' : ''}<span class="tag dstate dyn" hidden></span>`
  const body = [
    q.invalidated ? field('Look again', q.invalidated) : '',
    q.answer ? field('Decided', q.answer) : '',
    field('Why it matters', q.why),
    field('For example', q.example),
    q.type === 'contradiction' && passages ? fieldHtml('The two passages', passages) : '',
    `<div class="choices" role="radiogroup" aria-label="Choices">${choices}<button type="button" class="choice other dother">Suggest another approach</button></div>`,
    plannedLine,
    diagramFig(ctx, diagramOf(q.diagram), { cls: 'dq' }),
    field('Recommendation', q.recommendation),
    subFold('Supporting details', null, support),
    `<div class="dact"><button type="button" class="btn primary dsave" disabled>Save decision</button><button type="button" class="btn dcomment">Comment</button><button type="button" class="btn ddefer">Defer</button><button type="button" class="linkbtn dundo" hidden>Undo</button><span class="dsaid dyn muted"></span></div>`,
  ].join('')
  return item(ctx, ctx.refs.decisions[k], head, body, { gist: q.why, cls: `decision ${q.type}`, anchor: `dec-${k + 1}`, n: k, open: q.needed })
}

function decisionsSect(ctx, decisions, docWord, touched) {
  if (!decisions.length) return ''
  const open = decisions.filter((q) => q.needed).length
  const guide = '<div class="guide" hidden><span class="gpos dyn"></span><button type="button" class="btn gback">Back</button><button type="button" class="btn primary gnext">Next</button><button type="button" class="linkbtn gexit">Leave guided review</button></div>'
  const lead = `<p class="muted">${esc(`One decision in each box, the ones that need an answer first. Pick a choice to see what it changes, then save it. A decision you leave alone stays as the ${docWord} has it.`)}</p>`
  const cards = decisions.map((q, k) => decisionCard(ctx, q, k, docWord, touched.decisions.has(q.id))).join('')
  return sect(ctx, 'Decisions', `${lead}${guide}${cards}`, { id: 'decisions', cls: 'grp dsec', count: decisions.length, toggle: true, live: open ? `${open} open` : String(decisions.length) })
}

// "Needs your review": what the reader must look at, in order of consequence, each a link to its place.
function needsBlock(ctx, decisions, extras, docWord) {
  const rows = []
  decisions.forEach((q, k) => { if (q.needed) rows.push(`<li><a href="#dec-${k + 1}">${inline(q.question)}</a> ${kindTag(q.type)} <span class="tag nstate dyn" data-d="${k}" hidden></span></li>`) })
  for (const [anchor, text, word, tone] of extras) rows.push(`<li><a href="#${anchor}">${esc(text)}</a> ${tone ? badge(word, tone) : `<span class="tag">${esc(word)}</span>`}</li>`)
  const quiet = decisions.filter((q) => !q.needed && q.type !== 'decided').length
  if (quiet) rows.push(`<li><a href="#decisions">${esc(`${quiet} proposed decision${quiet === 1 ? '' : 's'} or assumption${quiet === 1 ? '' : 's'} the ${docWord} already follows`)}</a> <span class="tag">No answer needed</span></li>`)
  const list = rows.length ? `<ol class="needs">${rows.join('')}</ol>` : `<p>${esc(`Nothing needs a decision. Read the ${docWord}; Send with nothing to change is the go-ahead.`)}</p>`
  return block(ctx, 'Needs your review', list, { count: rows.length || null, open: true, comment: false, tone: decisions.some((q) => q.needed) ? 'warn' : '' })
}

// The two ways into the rest of the page.
const entryPoints = (decisions, changed, fullHref, fullWord) => `<div class="entry">${decisions.length ? '<button type="button" class="btn primary gstart">Start guided review</button>' : ''}${changed ? '<a class="btn" href="#changed">Review changes</a>' : ''}<a class="btn" href="#${fullHref}">${esc(fullWord)}</a></div>`

// ── what a revision did with the last review ────────────────────────────────
// After a revision the Architect answers every comment and every saved decision: what was asked, what
// changed, where, and what is still open. `where` names places in plain words ("step 3", "decision 2",
// "diagram", a section name); a place the page knows becomes a link, and that place is marked as changed.
const DISPOSITIONS = { applied: ['Applied', 'ok'], partly: ['Applied in part', 'warn'], declined: ['Not applied', 'bad'], answered: ['Answered', ''] }
const PLACE = /^(step|decision|batch)\s+#?(\d{1,3})$/i
function placesIn(review) {
  const steps = new Set()
  const decisions = new Set()
  const names = new Set()
  for (const r of arr(review.responses).map(obj)) {
    for (const w of strs(r.where)) {
      const m = PLACE.exec(w.trim())
      if (m && m[1].toLowerCase() === 'step') steps.add(Number(m[2]))
      else if (m && m[1].toLowerCase() === 'decision') decisions.add(`decision:${Number(m[2])}`)
      else names.add(w.trim().toLowerCase())
    }
  }
  return { steps, decisions, names }
}
function responsesBlock(ctx, review, linkFor) {
  const list = arr(review.responses).map(obj).filter((r) => txt(r.to).trim() || txt(r.changed).trim())
  if (!list.length) return ''
  const open = list.filter((r) => txt(r.open).trim()).length
  const rows = list.map((r) => {
    const [word, tone] = DISPOSITIONS[txt(r.disposition)] || ['Answered', '']
    const where = strs(r.where).map((w) => {
      const link = linkFor(w.trim())
      return link ? `<li><a href="#${link[0]}">${esc(link[1])}</a></li>` : `<li>${esc(w)}</li>`
    }).join('')
    return rec(inline(txt(r.to) || 'Your comment'), tone ? badge(word, tone) : `<span class="tag">${esc(word)}</span>`, `${field('What changed', r.changed)}${where ? fieldHtml('Updated', `<ul class="places">${where}</ul>`) : ''}${field('Still open', r.open)}`)
  })
  const gist = `${list.length} point${list.length === 1 ? '' : 's'} from your last review answered.${open ? ` ${open} still open.` : ''}`
  return block(ctx, 'What changed since your review', `<p class="muted">${esc(gist)}</p>${recs(rows)}`, { count: list.length, open: true, anchor: 'changed', tone: open ? 'warn' : '' })
}

// The two or three sentences under the title: what happens today, and what happens after this change.
const ledeOf = (review) => `${field('Today', review.today)}${field('After this change', review.outcome)}`

// ── design ──────────────────────────────────────────────────────────────────
const DESIGN_KINDS = [
  ['data-model', 'Data model'], ['api', 'APIs'], ['payload', 'Network payloads'], ['query', 'Queries'],
  ['algorithm', 'Algorithms'], ['workflow', 'Workflow structure'], ['flow', 'Flows'], ['dependency', 'Dependencies'],
  ['ui-hook', 'UI hooks'],
  ['ui-component', 'UI components'],
]
const KIND_HEADINGS = new Map(DESIGN_KINDS)
function kindHeading(k) { return KIND_HEADINGS.get(txt(k)) || 'Other' }
const CHANGE_TONES = { new: 'ok', changed: 'warn', removed: 'bad' }

// When the Architect drew no picture, the page draws one from the contract's own parts: one row per kind,
// the screen at the top and the stored data at the bottom, with an arrow for every call a part names.
const KIND_ORDER = ['ui-component', 'ui-hook', 'api', 'payload', 'workflow', 'flow', 'algorithm', 'query', 'data-model', 'dependency']
const KIND_WORDS = { 'data-model': 'Data model', api: 'API', payload: 'Payload', query: 'Query', algorithm: 'Algorithm', workflow: 'Workflow', flow: 'Flow', dependency: 'Dependency', 'ui-hook': 'UI hook', 'ui-component': 'UI component' }
// Rows of a derived picture: parts keep their row, and a row with too many parts continues on the next.
function rowsOf(nodes) {
  const inRow = new Map()
  return nodes.map((n) => {
    const k = inRow.get(n.rank) || 0
    inRow.set(n.rank, k + 1)
    return { ...n, rank: n.rank * 100 + Math.floor(k / DG_ROW) }
  })
}
function derivedDesignDiagram(sections) {
  const nodes = sections.map((s, i) => ({
    id: `s${i}`, label: txt(s.name) || 'unnamed', group: KIND_WORDS[txt(s.kind)] || 'Other', change: txt(s.change),
    rank: KIND_ORDER.indexOf(txt(s.kind)) < 0 ? KIND_ORDER.length : KIND_ORDER.indexOf(txt(s.kind)),
  }))
  const edges = []
  sections.forEach((s, i) => {
    for (const use of strs(s.uses)) {
      const j = sections.findIndex((t, k) => k !== i && txt(t.name).trim() && use.includes(txt(t.name).trim()))
      if (j >= 0) edges.push({ from: `s${i}`, to: `s${j}`, label: 'uses' })
    }
  })
  return { kind: 'flow', title: 'What this contract changes', caption: 'Drawn from the parts of the contract, one row per kind. The contract gave no diagram of its own.', derived: true, nodes: rowsOf(nodes), edges }
}
// The picture a design review opens with. A part named like a section of the contract links to that section.
function designDiagram(design, sections) {
  const g = diagramOf(obj(design.review).diagram) || diagramOf(derivedDesignDiagram(sections))
  if (!g) return null
  const byName = new Map(sections.map((s, i) => [txt(s.name).trim().toLowerCase(), i]))
  for (const n of g.nodes) {
    const i = byName.get(n.label.toLowerCase())
    if (i !== undefined) n.links.push({ id: `sec-${i + 1}`, text: `${kindHeading(sections[i].kind)} · ${txt(sections[i].name)}` })
  }
  return g
}

function designPage(d, ctx) {
  const design = obj(d.design)
  const review = obj(design.review)
  const sections = arr(design.sections).map(obj)
  const quality = obj(design.quality)
  const decisions = decisionsOf('design', d)
  const touched = placesIn(review)
  const changed = arr(review.responses).length > 0
  const linkFor = (w) => {
    const m = PLACE.exec(w)
    if (m && m[1].toLowerCase() === 'decision') {
      const k = decisions.findIndex((q) => q.n === Number(m[2]))
      return k >= 0 ? [`dec-${k + 1}`, `Decision · ${decisions[k].question}`] : null
    }
    if (/^(the )?diagram$/i.test(w)) return ['how', 'The diagram']
    const i = sections.findIndex((s) => txt(s.name).trim().toLowerCase() === w.toLowerCase())
    return i >= 0 ? [`sec-${i + 1}`, `${kindHeading(sections[i].kind)} · ${txt(sections[i].name)}`] : null
  }

  const kinds = []
  for (const [k, heading] of [...DESIGN_KINDS, ['', 'Other']]) {
    const inKind = sections.map((s, i) => ({ s, i })).filter(({ s }) => (k ? txt(s.kind) === k : !KIND_HEADINGS.has(txt(s.kind))))
    if (inKind.length) kinds.push({ heading, inKind })
  }
  const qualityHtml = `<div class="recs">${['performance', 'scale', 'security'].map((q) => {
    const list = strs(quality[q])
    return rec(esc(q[0].toUpperCase() + q.slice(1)), list.length ? '' : '<span class="muted">defaults hold</span>', list.length ? `<div class="prose">${ul(list)}</div>` : '')
  }).join('')}</div>`
  const growth = arr(design.growth).map(obj).map((g) => rec(inline(g.workflow), '', `${field('Driven by', g.driver)}${field('Growth', g.growth)}${field('Evidence', g.evidence)}`))
  const failures = arr(design.failureModes).map(obj).map((f) => [txt(f.case), txt(f.behavior)])

  const patterns = arr(design.patterns).map(obj)
  const departures = ['performance', 'scale', 'security'].flatMap((q) => strs(quality[q]))

  // Open: the summary. Folded: the reference lists a reader checks one row at a time.
  const overview = [
    block(ctx, 'How it works', diagramFig(ctx, designDiagram(design, sections)), { open: true, anchor: 'how' }),
    responsesBlock(ctx, review, linkFor),
    decisions.length || changed ? needsBlock(ctx, decisions, [], 'design contract') : '',
    decisions.length || changed ? entryPoints(decisions, changed, 'contract', 'View full contract') : '',
    block(ctx, 'Summary', proseFold(design.summary, 'lede') || none('No summary was written.'), { open: true }),
    facts([...kinds.map(({ heading, inKind }) => [inKind.length, heading]), [failures.length, 'Failure modes'], [patterns.length, 'Patterns']]),
    block(ctx, 'Quality: deviations from the defaults', qualityHtml, { count: departures.length || null, gist: departures[0] || 'Performance, scale and security follow the defaults.' }),
    block(ctx, 'How time grows', recs(growth), { count: growth.length || null, gist: growth.map((g) => txt(g.workflow)).filter(Boolean).join(' · ') }),
    block(ctx, 'Failure modes', pairs(failures, ['Case', 'What happens']), { count: failures.length || null, gist: failures.map(([c]) => c).filter(Boolean).join(' · ') }),
  ].join('')

  const groups = [decisionsSect(ctx, decisions, 'design contract', touched), ...kinds.map(({ heading, inKind }, gi) => sect(ctx, heading, inKind.map(({ s, i }) => designItem(s, ctx.refs.sections[i], ctx, `sec-${i + 1}`, touched.names.has(txt(s.name).trim().toLowerCase()))).join(''), { count: inKind.length, toggle: true, id: gi === 0 ? 'contract' : '' }))]
  if (patterns.length) {
    const names = patterns.map((p) => txt(p.pattern)).filter(Boolean).join(' · ')
    groups.push(sect(ctx, 'Patterns that apply', item(ctx, ctx.refs.patterns, '<h3>From the pattern catalog</h3>', pairs(patterns.map((p) => [txt(p.pattern), txt(p.appliesTo)]), ['Pattern', 'Applies to']), { gist: names }), { count: patterns.length }))
  }
  return { overview, body: groups.join(''), title: txt(review.title).trim(), lede: ledeOf(review) }
}

// Side by side helps only when the two sides are of like size; a line beside a page leaves a hole.
function beforeAfter(before, after) {
  const sides = [['Before', txt(before)], ['After', txt(after)]].filter(([, t]) => t.trim())
  if (!sides.length) return ''
  const sizes = sides.map(([, t]) => t.length)
  const paired = sides.length === 2 && Math.min(...sizes) * 3 >= Math.max(...sizes)
  return `<div class="ba${paired ? '' : ' one'}">${sides.map(([l, t]) => `<div class="side ${l.toLowerCase()}"><div class="k">${l}</div>${prose(t)}</div>`).join('')}</div>`
}

function designItem(s, id, ctx, anchor = '', touched = false) {
  const change = txt(s.change)
  const states = arr(s.states).map(obj)
  const statesHtml = subFold('States', states.length, states.map((st) => `<div class="state"><div class="k">${esc(txt(st.name) || 'state')}</div>${txt(st.sketch).trim() ? pre(st.sketch) : ''}</div>`).join(''))
  const head = `<h3>${inline(txt(s.name) || 'unnamed')}</h3>${CHANGE_TONES[change] ? badge(change, CHANGE_TONES[change]) : ''}${touched ? '<span class="tag chg">Changed since your review</span>' : ''}`
  const body = `${beforeAfter(s.before, s.after)}${prose(s.notes, 'note')}${codeList('Calls', s.uses)}${statesHtml}${field('Growth', s.growth)}${field('Running executions', s.inFlight)}`
  return item(ctx, id, head, body, { gist: s.notes, anchor })
}

// ── plan ────────────────────────────────────────────────────────────────────
const VERDICT_TONES = { verified: 'ok', refuted: 'bad', unverifiable: 'warn' }
const NEED_TONES = { ready: 'ok', prepare: 'warn', missing: 'bad' }
const testRecs = (tests) => recs(tests.map((t) => rec(`<code>${ident(t.name)}</code>`, '', prose(t.protects))))

// Which steps a part of the picture is built by: the steps that touch one of its files.
const sharesFile = (a, b) => a.some((f) => b.includes(f))
function derivedPlanDiagram(steps) {
  const nodes = steps.map((s, i) => ({ id: `t${i}`, label: `${i + 1} · ${txt(s.title) || 'untitled'}`, group: 'Step', files: strs(s.files) }))
  // Two steps that change the same file depend on each other; each file joins a step to the next one that touches it.
  const edges = []
  const lastFor = new Map()
  steps.forEach((s, i) => {
    const from = new Map()
    for (const f of strs(s.files)) {
      if (lastFor.has(f)) from.set(lastFor.get(f), [...(from.get(lastFor.get(f)) || []), f])
      lastFor.set(f, i)
    }
    for (const [j, files] of from) edges.push({ from: `t${j}`, to: `t${i}`, label: `${path.basename(files[0])}${files.length > 1 ? ` + ${files.length - 1}` : ''}` })
  })
  return { kind: 'flow', title: 'Steps that change the same files', caption: 'Drawn from the files each step names: an arrow joins two steps that change the same file. The plan gave no diagram of its own.', derived: true, nodes, edges }
}
function planDiagram(plan, steps) {
  const g = diagramOf(obj(plan.review).diagram) || diagramOf(derivedPlanDiagram(steps))
  if (!g) return null
  for (const n of g.nodes) {
    steps.forEach((s, i) => {
      if (n.links.length < 4 && n.files.length && sharesFile(n.files, strs(s.files))) n.links.push({ id: `step-${i + 1}`, text: `Step ${i + 1} · ${txt(s.title) || 'untitled'}` })
    })
  }
  return g
}

function planPage(d, ctx) {
  const req = obj(d.requirements)
  const plan = obj(d.plan)
  const gate = obj(d.gate)
  const review = obj(plan.review)
  const steps = arr(plan.steps).map(obj)
  const batches = arr(plan.batches).map(obj)
  const decisions = decisionsOf('plan', d)
  const touched = placesIn(review)
  const lede = ledeOf(review)

  const criteria = arr(req.successCriteria).map(obj).map((c) => rec(inline(c.name), txt(c.kind) ? `<span class="tag">${esc(c.kind)}</span>` : '', prose(c.check)))

  const vm = obj(req.verifyMethod)
  const live = obj(gate.liveCheck)
  const mode = txt(live.mode) || txt(vm.liveCheck)
  const needs = (arr(live.needs).length ? arr(live.needs) : arr(vm.needs)).map(obj)
  const needBadges = (n) => `${NEED_TONES[txt(n.status)] ? badge(n.status, NEED_TONES[txt(n.status)]) : txt(n.status) ? `<span class="tag">${esc(n.status)}</span>` : ''}${txt(n.kind) ? `<span class="tag">${esc(n.kind)}</span>` : ''}`
  const liveHtml = mode || needs.length
    ? `<p>Mode: <strong>${esc(mode || 'not stated')}</strong></p>${recs(needs.map((n) => rec(inline(n.what), needBadges(n), prose(n.how))))}`
    : ''

  // A claim the check could not confirm is an unverified claim, and is named as one.
  const claims = arr(gate.claimChecks).map(obj)
  const verified = claims.filter((c) => txt(c.verdict) === 'verified').length
  const doubtful = claims.filter((c) => ['refuted', 'unverifiable'].includes(txt(c.verdict)))
  const claimWord = (c) => (txt(c.verdict) === 'unverifiable' ? 'unverified claim' : txt(c.verdict))
  const claimHtml = claims.length
    ? `<p>${esc(`${verified} of ${claims.length} claims in the plan were checked against the code and hold.`)}${doubtful.length ? ' The rest:' : ''}</p>${recs(doubtful.map((c) => rec(inline(c.claim), badge(claimWord(c), VERDICT_TONES[txt(c.verdict)]), prose(c.evidence))))}`
    : ''

  const issues = arr(gate.criteriaIssues).map(obj).map((x) => rec(inline(strs(x.criteria).join(', ') || 'Criteria'), '', `${field('Problem', x.problem)}${field('Consequence', x.soWhat)}${field('Evidence', x.evidence)}`))

  const size = obj(gate.planSize)
  const chars = num(size.chars)
  const budget = num(size.budget)
  const over = size.over === true || (chars !== null && budget !== null && chars > budget)
  const sizeFact = chars !== null
    ? [`${fmtNum(chars)}${budget !== null ? ` of ${fmtNum(budget)}` : ''}`, 'Plan size', over ? ` ${badge('over budget', 'bad')}` : '']
    : [null, '']

  const timing = arr(gate.timing).map(obj).sort((a, b) => (num(b.minutes) ?? -1) - (num(a.minutes) ?? -1))
  const timingRows = timing.map((t) => [esc(t.label), esc(num(t.minutes) === null ? '' : num(t.minutes).toFixed(1)), esc(num(t.outputChars) === null ? '' : `${fmtNum(t.outputChars)} chars`)])
  const minutes = timing.reduce((n, t) => n + (num(t.minutes) ?? 0), 0)

  const design = obj(d.design)
  const digest = []
  if (d.design && typeof d.design === 'object') {
    const sections = arr(design.sections).map(obj)
    for (const [k, heading] of DESIGN_KINDS) {
      const names = sections.filter((s) => txt(s.kind) === k).map((s) => txt(s.name) || 'unnamed')
      if (names.length) digest.push(rec(esc(heading), `<span class="count">${names.length}</span>`, `<div class="prose">${ul(names)}</div>`))
    }
  }

  const testCount = steps.reduce((n, st) => n + arr(st.tests).length, 0)
  const needLine = [mode ? `Mode: ${mode}` : '', needs.length ? `${needs.length} thing${needs.length === 1 ? '' : 's'} needed` : ''].filter(Boolean).join(' · ')

  // "How it works" as a table: what starts each piece of work, and what a person can then observe. A row
  // whose behavior is not agreed says so.
  const how = arr(review.howItWorks).map(obj).filter((r) => txt(r.event).trim())
  const cell = (label, v, extra = '') => `<span class="k th">${label}</span>${inline(v)}${extra}`
  const howTable = how.length
    ? table(['Event', 'What starts', 'Observable result'], how.map((r) => [cell('Event', r.event, r.needsDecision === true ? ` ${badge('Needs decision', 'warn')}` : ''), cell('What starts', r.starts), cell('Observable result', r.result)]), [], 'how')
    : ''

  const linkFor = (w) => {
    const m = PLACE.exec(w)
    const n = m ? Number(m[2]) : 0
    const what = m ? m[1].toLowerCase() : ''
    if (what === 'step') return steps[n - 1] ? [`step-${n}`, `Step ${n} · ${txt(steps[n - 1].title) || 'untitled'}`] : null
    if (what === 'batch') return batches.length >= 2 && batches[n - 1] ? [`batch-${n}`, `Batch ${n} · ${txt(batches[n - 1].title) || 'untitled'}`] : null
    if (what === 'decision') {
      const k = decisions.findIndex((q) => q.n === n)
      return k >= 0 ? [`dec-${k + 1}`, `Decision · ${decisions[k].question}`] : null
    }
    if (/^(the )?diagram$/i.test(w)) return ['how', 'The diagram']
    if (/^(success )?criteria$/i.test(w)) return ['expected', 'Expected behavior']
    if (/^tests?$/i.test(w)) return ['planned-tests', 'Planned tests']
    return null
  }

  // The first screen: the picture, what the last review changed, what needs an answer, and the two ways
  // on. File paths, call chains, fixtures, commands and the planning record are all further down.
  const extras = []
  if (issues.length) extras.push(['criteria-issues', `${issues.length} problem${issues.length === 1 ? '' : 's'} with the success criteria`, 'Criteria issue', 'warn'])
  if (doubtful.length) extras.push(['checks', `${doubtful.length} claim${doubtful.length === 1 ? '' : 's'} in the plan could not be confirmed`, 'Unverified claim', 'warn'])
  if (over) extras.push(['record', 'The plan is over its size budget', 'Plan size', 'warn'])
  const changed = arr(review.responses).length > 0
  // A plan that follows an agreed design does not say again what changes and how it works. It says that
  // the design stands, and what the check of the plan against it found.
  const contract = contractState(d)
  // A plan from before the review part existed keeps the page it had.
  const follows = contract.state !== 'none' && Object.keys(review).length > 0 && !how.length && !txt(review.today).trim()
  const stands = {
    agrees: [badge('Agrees with the design', 'ok'), 'This plan builds the design contract you agreed. What changes and how it works are in the design review, and are not repeated here.'],
    differs: [badge(`${contract.diffs.length} difference${contract.diffs.length === 1 ? '' : 's'} from the design`, 'warn'), 'This plan does not build the design contract you agreed in every part. Each difference is a decision below: keep the plan, or keep the design.'],
    unchecked: [badge('Not checked against the design', 'warn'), 'The check of this plan against the design contract you agreed did not run. Silence is not agreement.'],
  }[contract.state]
  const overview = [
    follows ? `<p class="agreed">${stands[0]} ${esc(stands[1])}${contract.state === 'differs' ? ' <a href="#decisions">See the differences</a>' : ''}</p>` : '',
    block(ctx, follows ? 'How it is built' : 'How it works', `${diagramFig(ctx, planDiagram(plan, steps))}${howTable}`, { open: true, anchor: 'how' }),
    responsesBlock(ctx, review, linkFor),
    needsBlock(ctx, decisions, extras, 'plan'),
    entryPoints(decisions, changed, 'implementation', 'View full plan'),
    lede ? '' : block(ctx, 'What to build', proseFold(req.requirements) || none('No requirements text was recorded.'), { open: true }),
    facts([[decisions.length, 'Decisions'], [steps.length, 'Steps'], [batches.length >= 2 ? batches.length : 0, 'Batches'], [testCount, 'Planned tests'], [criteria.length, 'Criteria']]),
  ].join('')

  // An open step shows why it exists, what it touches and how it is accepted. The engineer's guidance and
  // the test list stay folded: the tests are also under Verification.
  const stepHtml = (i, h = 'h3') => {
    const s = steps[i]
    const tests = arr(s.tests).map(obj)
    const files = strs(s.files)
    const tags = [files.length ? `${files.length} file${files.length === 1 ? '' : 's'}` : '', tests.length ? `${tests.length} test${tests.length === 1 ? '' : 's'}` : ''].filter(Boolean).map((t) => `<span class="tag">${esc(t)}</span>`).join('')
    const mark = touched.steps.has(i + 1) ? '<span class="tag chg">Changed since your review</span>' : ''
    const body = `${prose(s.intent, 'intent')}${subFold('Files', files.length, codes(files), true)}${subFold('Acceptance', strs(s.acceptance).length, bullets(s.acceptance), true)}${subFold('Guidance', strs(s.guidance).length, bullets(s.guidance))}${subFold('Reuse', strs(s.reuse).length, bullets(s.reuse))}${subFold('Tests', tests.length, testRecs(tests))}`
    return item(ctx, ctx.refs.steps[i], `<${h}>${esc(`Step ${i + 1} · ${txt(s.title) || 'untitled'}`)}</${h}>${tags}${mark}`, body, { gist: s.intent, cls: 'step', anchor: `step-${i + 1}` })
  }
  // Batches with their steps inside. A batch leads with what works when it is complete.
  const stepsBody = () => {
    if (batches.length < 2) return steps.map((_, i) => stepHtml(i)).join('')
    // A step listed in two batches shows once, under the first; a step in no batch is still shown.
    const placed = new Set()
    const parts = batches.map((b, bi) => {
      const mine = []
      for (const n of arr(b.steps).map(num)) {
        if (n === null || !Number.isInteger(n) || n < 1 || n > steps.length || placed.has(n - 1)) continue
        placed.add(n - 1)
        mine.push(n)
      }
      return `<div class="batch-group" id="batch-${bi + 1}"><h3>${esc(`Batch ${bi + 1} · ${txt(b.title) || 'untitled'}`)}</h3>${field('Works when complete', b.works)}${prose(b.why, 'muted')}${mine.map((n) => stepHtml(n - 1, 'h4')).join('') || none('No steps.')}</div>`
    })
    const rest = steps.map((_, i) => i).filter((i) => !placed.has(i))
    if (rest.length) parts.push(`<div class="batch-group"><h3>Not in a batch</h3>${rest.map((i) => stepHtml(i, 'h4')).join('')}</div>`)
    return parts.join('')
  }

  const testPlan = steps.map((s, i) => {
    const tests = arr(s.tests).map(obj)
    return tests.length ? subFold(`Step ${i + 1} · ${txt(s.title) || 'untitled'}`, tests.length, testRecs(tests)) : ''
  }).join('')

  const body = [
    decisionsSect(ctx, decisions, 'plan', touched),
    sect(ctx, 'Implementation', () => [
      block(ctx, 'Approach', proseFold(plan.summary) || none('No plan summary was written.'), { open: !lede, gist: plan.summary, area: 'Implementation' }),
      stepsBody() || none('The plan has no steps.'),
    ].join(''), { id: 'implementation', count: steps.length, toggle: steps.length > 0 }),
    // Expected behavior first. Checks that already ran are kept apart from tests that are only planned.
    sect(ctx, 'Verification', () => [
      block(ctx, 'Expected behavior', criteria.length ? `<p class="muted">The success criteria agreed before planning. Each one is checked after the build.</p>${recs(criteria)}` : '', { count: criteria.length || null, open: true, area: 'Verification', anchor: 'expected' }),
      block(ctx, 'Criteria issues', recs(issues), { count: issues.length || null, tone: 'warn', open: true, area: 'Verification', anchor: 'criteria-issues' }),
      block(ctx, 'Checks already run', claimHtml, { count: doubtful.length || null, tone: doubtful.length ? 'warn' : '', gist: `${verified} of ${claims.length} claims hold.${doubtful.length ? ` ${doubtful.length} not confirmed.` : ''}`, area: 'Verification', anchor: 'checks' }),
      block(ctx, 'Planned tests', testPlan ? `<p class="muted">Not run yet. The build writes these tests and runs them.</p>${testPlan}` : '', { count: testCount || null, gist: 'Not run yet. The build writes these tests and runs them.', area: 'Verification', anchor: 'planned-tests' }),
      block(ctx, 'Planned live check', liveHtml, { gist: needLine, area: 'Verification' }),
    ].join(''), { id: 'verification', count: criteria.length || null, toggle: true }),
    sect(ctx, 'Reference', () => [
      lede ? block(ctx, 'What was asked', proseFold(req.requirements), { gist: req.requirements, area: 'Reference' }) : '',
      block(ctx, 'Design contract digest', recs(digest), { area: 'Reference' }),
      block(ctx, 'Planning record', `${facts([sizeFact])}${table(['Part', 'Minutes', 'Output size'], timingRows, [1, 2])}`, { gist: [minutes ? `${minutes.toFixed(1)} minutes in ${timing.length} part${timing.length === 1 ? '' : 's'}` : '', chars !== null ? `plan size ${fmtNum(chars)}` : ''].filter(Boolean).join(' · '), comment: false, anchor: 'record' }),
    ].join(''), { id: 'reference', toggle: true }),
  ].join('')
  return { overview, body, title: txt(review.title).trim(), lede }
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

// A change review opens with the plan's own picture, with every part this batch changed marked and linked
// to its change. With no picture in the plan, it draws which plan step each change builds.
function changesDiagram(d, changes, planSteps) {
  const own = diagramOf(obj(d.changes).diagram) || diagramOf(obj(obj(d.plan).review).diagram)
  if (own) {
    // An arrow that belongs to one choice of an open decision is not part of what was built.
    own.edges = own.edges.filter((e) => !e.choice)
    for (const n of own.nodes) {
      changes.forEach((ch, i) => {
        if (!n.files.length || !sharesFile(n.files, strs(ch.files))) return
        n.hit = true
        if (n.links.length < 4) n.links.push({ id: `change-${i + 1}`, text: `Change ${i + 1} · ${txt(ch.purpose) || 'untitled'}` })
      })
    }
    if (own.nodes.some((n) => n.hit)) own.caption = `${own.caption}${own.caption ? ' ' : ''}A heavy border marks a part this batch changed.`
    return own
  }
  const nodes = []
  const edges = []
  const stepIds = new Set()
  changes.forEach((ch, i) => {
    const n = num(ch.step)
    nodes.push({ id: `c${i}`, label: `${i + 1} · ${txt(ch.purpose) || 'untitled'}`, group: 'Change', change: txt(ch.deviation).trim() ? 'changed' : '', note: txt(ch.why), rank: 1 })
    if (n === null) return
    if (!stepIds.has(n)) {
      stepIds.add(n)
      nodes.push({ id: `p${n}`, label: n === 0 ? 'Not in the plan' : `Step ${n}${txt(obj(planSteps[n - 1]).title) ? ` · ${txt(obj(planSteps[n - 1]).title)}` : ''}`, group: 'Plan', rank: 0 })
    }
    edges.push({ from: `p${n}`, to: `c${i}`, label: txt(ch.deviation).trim() ? 'built with a deviation' : 'built by' })
  })
  const g = diagramOf({ kind: 'flow', title: 'What was built for each plan step', caption: 'Drawn from the change list. The plan gave no diagram of its own.', derived: true, nodes: rowsOf(nodes), edges })
  if (g) changes.forEach((ch, i) => { const n = g.nodes.find((x) => x.label.startsWith(`${i + 1} · `) && x.group === 'Change'); if (n) n.links.push({ id: `change-${i + 1}`, text: `Change ${i + 1}` }) })
  return g
}

function changesPage(d, ctx) {
  const c = obj(d.changes)
  const planSteps = arr(obj(d.plan).steps).map(obj)
  const hasPlan = Boolean(d.plan && typeof d.plan === 'object')
  const changes = arr(c.changes).map(obj)
  const [outcomeText, tone] = OUTCOMES[txt(c.outcome)] || ['Outcome not recorded', 'warn']

  const results = arr(c.results).map(obj).map((r) => rec(inline(r.name), r.passed === true ? badge('passed', 'ok') : r.passed === false ? badge('failed', 'bad') : badge('unknown', 'warn'), prose(r.detail)))
  const commit = obj(c.commit)
  const commitHtml = txt(commit.sha) || txt(commit.message) ? `<p class="commit"><span class="k">Commit</span> <code>${esc(txt(commit.sha).slice(0, 12))}</code> ${esc(commit.message)}</p>` : ''
  const env = arr(c.environmentIssues).map(obj).map((e) => [txt(e.problem), txt(e.evidence)])
  const findings = arr(c.unresolvedBlocking).map(obj)
  const findingHtml = findings.map((f, i) => {
    const where = txt(f.file) ? `${txt(f.file)}${num(f.line) ? `:${num(f.line)}` : ''}` : ''
    return `<div class="item"><div class="ih"><h4>${inline(txt(f.summary) || 'Unresolved finding')}</h4>${txt(f.severity) ? badge(f.severity, 'bad') : ''}</div>${field('Consequence', f.soWhat)}${where ? fieldHtml('Where', `<code>${esc(where)}</code>`) : ''}${field('Suggested fix', f.fix)}${slot(ctx, ctx.refs.findings[i])}</div>`
  }).join('')

  const allTests = arr(c.tests).map(obj)
  const lowTests = allTests.filter((t) => txt(t.value) === 'low').length
  const deviating = changes.filter((ch) => txt(ch.deviation).trim()).length
  const failed = arr(c.results).map(obj).filter((r) => r.passed === false).length
  const passed = arr(c.results).map(obj).filter((r) => r.passed === true).length

  // Open: what needs a decision. Folded: results that all passed.
  const overview = [
    `<p class="outcome">${badge(outcomeText, tone)}</p>`,
    batchLine(c, ctx.batch) ? `<p>${esc(batchLine(c, ctx.batch))}</p>` : '',
    commitHtml,
    block(ctx, 'How it fits together', diagramFig(ctx, changesDiagram(d, changes, planSteps)), { open: true }),
    facts([[changes.length, 'Changes'], [deviating, 'Deviations'], [allTests.length, 'Tests'], [lowTests, 'Low-value tests'], [findings.length, 'Findings']]),
    block(ctx, 'Unresolved findings', findingHtml, { count: findings.length || null, tone: 'bad', comment: false, open: true }),
    block(ctx, 'Environment issues', pairs(env, ['Problem', 'Evidence']), { count: env.length || null, tone: 'warn', open: true }),
    block(ctx, 'Success criteria', recs(results), { count: results.length || null, open: failed > 0, gist: `${passed} of ${results.length} passed.${failed ? ` ${failed} failed.` : ''}` }),
  ].join('')

  const stepLabel = (ch) => {
    const n = num(ch.step)
    if (n === null) return ''
    if (n === 0) return 'not in the plan'
    const title = hasPlan ? txt(obj(planSteps[n - 1]).title) : ''
    return title ? `Step ${n} · ${title}` : `Step ${n}`
  }
  const stepField = (ch) => (stepLabel(ch) ? fieldHtml('Plan step', esc(stepLabel(ch))) : '')
  const base = txt(c.base).trim()
  const diffCmd = (files) => (files.length ? `git diff ${base ? `${shq(base)} ` : ''}-- ${files.map(shq).join(' ')}` : '')

  const deviations = changes.map((ch, i) => ({ ch, i })).filter(({ ch }) => txt(ch.deviation).trim())
  const devHtml = sect(ctx, 'Deviations from the plan', deviations.map(({ ch, i }) => `<div class="item dev"><h3>${esc(`Change ${i + 1} · ${txt(ch.purpose) || 'untitled'}`)}</h3>${field('Deviation', ch.deviation)}${stepField(ch)}<p><a href="#change-${i + 1}">See the change</a></p></div>`).join(''), { count: deviations.length })

  const byPurpose = new Map()
  changes.forEach((ch, i) => {
    const p = txt(ch.purpose).trim() || 'Other changes'
    if (!byPurpose.has(p)) byPurpose.set(p, [])
    byPurpose.get(p).push(i)
  })
  const groupsHtml = [...byPurpose].map(([purpose, idx]) => `<div class="cluster"><h3>${inline(purpose)}</h3>${idx.map((i) => {
    const ch = changes[i]
    const files = strs(ch.files)
    const cmd = diffCmd(files)
    const head = `<h4>${esc(`Change ${i + 1}`)}</h4>${txt(ch.deviation).trim() ? badge('deviates from plan', 'warn') : ''}${files.length ? `<span class="tag">${esc(`${files.length} file${files.length === 1 ? '' : 's'}`)}</span>` : ''}`
    const inner = `${field('Why', ch.why)}${stepField(ch)}${codeList('Files', files)}${cmd ? `<div class="cmd"><code>${esc(cmd)}</code><button type="button" class="linkbtn copycmd">Copy</button></div>` : ''}`
    return item(ctx, ctx.refs.changes[i], head, inner, { gist: ch.why, anchor: `change-${i + 1}` })
  }).join('')}</div>`).join('')

  const tests = arr(c.tests).map(obj)
  const testHtml = [...testGroups(c)].map(([file, list]) => {
    const low = list.filter(({ t }) => txt(t.value) === 'low').length
    const head = `<h3><code>${ident(file)}</code></h3><span class="count">${list.length}</span>${low ? badge(`${low} low value`, 'bad') : ''}`
    return item(ctx, ctx.refs.testFiles.get(file), head, list.map(({ t, i }) => {
      const value = txt(t.value)
      return `<div class="test${value === 'low' ? ' low' : ''}"><div class="ih"><label class="keep"><input type="checkbox" data-ti="${i}" checked> <span>${ident(txt(t.name) || 'unnamed')}</span></label>${value === 'low' ? badge('low value — consider removing', 'bad') : ''}</div>${field('Protects', t.protects)}${value ? fieldHtml('Usefulness', `${VALUE_TONES[value] ? badge(value, VALUE_TONES[value]) : esc(value)} <span class="muted">agent estimate</span>`) : ''}${field('Why', t.valueWhy)}${slot(ctx, ctx.refs.tests[i])}</div>`
    }).join(''), { cls: 'tfile', open: low > 0 })
  }).join('')

  const hy = obj(c.hygiene)
  const hygieneHtml = [fieldList('Ran', hy.ran), fieldList('Fixed', hy.fixed), fieldList('Remaining', hy.remaining)].join('')

  const body = [
    devHtml,
    sect(ctx, 'Changes by purpose', groupsHtml || none('No changes were recorded.'), { count: changes.length, toggle: changes.length > 0 }),
    sect(ctx, 'Test map', tests.length ? `<p class="muted">Unchecked tests are sent back as excluded.</p>${testHtml}` : none('No tests were recorded.'), { count: tests.length, toggle: tests.length > 0 }),
    sect(ctx, 'Hygiene', hygieneHtml || none('No hygiene run was recorded.')),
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
// Layout: a contents rail beside one reading column. Three type roles: what a person wrote to be read is
// set in a serif face, what is code is monospace, and what belongs to the page itself (labels, counts,
// buttons, the contents list) is the system sans. Colors follow the reader's light or dark setting. Only
// commentable items are boxed, so a box always means "you can comment here".
const CSS = `
:root {
  --bg: #f7f6f1; --surface: #fffefa; --fg: #1d2523; --muted: #5b6561; --line: #d8dbd2;
  --accent: #17604f; --accent-soft: #dfece6; --on-accent: #ffffff;
  --ok: #1d6b3a; --ok-soft: #dff1e5; --warn: #8a4b08; --warn-soft: #f6e8d2; --bad: #a3271f; --bad-soft: #f8e0dd;
  --code-bg: #eceae2;
  --font-prose: "Iowan Old Style", "Palatino Linotype", Palatino, "Book Antiqua", "URW Palladio L", Georgia, "Times New Roman", serif;
  --font-ui: system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  --font-mono: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
  --measure: 68ch; --inset: 1.4rem;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    --bg: #131614; --surface: #1b1f1d; --fg: #e7e9e3; --muted: #9da8a2; --line: #2f3733;
    --accent: #7fcfb6; --accent-soft: #17302a; --on-accent: #0c1a16;
    --ok: #79d39a; --ok-soft: #173225; --warn: #e9b56a; --warn-soft: #3a2c14; --bad: #f08a80; --bad-soft: #3d1c19;
    --code-bg: #252b28; color-scheme: dark;
  }
}
:root[data-theme="dark"] {
  --bg: #131614; --surface: #1b1f1d; --fg: #e7e9e3; --muted: #9da8a2; --line: #2f3733;
  --accent: #7fcfb6; --accent-soft: #17302a; --on-accent: #0c1a16;
  --ok: #79d39a; --ok-soft: #173225; --warn: #e9b56a; --warn-soft: #3a2c14; --bad: #f08a80; --bad-soft: #3d1c19;
  --code-bg: #252b28; color-scheme: dark;
}
* { box-sizing: border-box; }
[hidden] { display: none !important; }
body { margin: 0; background: var(--bg); color: var(--fg); font-family: var(--font-prose); font-size: 17px; line-height: 1.6; overflow-wrap: break-word; -webkit-font-smoothing: antialiased; }
body::before { content: ""; position: fixed; inset: 0 0 auto; height: env(safe-area-inset-top, 0px); z-index: 10; background: var(--surface); }
h1, h2, h3, h4 { margin: 0; font-family: var(--font-prose); font-weight: 600; line-height: 1.25; text-wrap: balance; }
h1 { font-size: 2.3rem; letter-spacing: -0.015em; line-height: 1.08; } h2 { font-size: 1.55rem; letter-spacing: -0.01em; } h3 { font-size: 1.14rem; } h4 { font-size: 1.04rem; }
p { margin: 0; }
ul, ol { margin: 0; padding-left: 1.3rem; }
li + li { margin-top: 0.3em; }
li::marker { color: var(--muted); }
code, pre { font-family: var(--font-mono); font-size: 0.8em; }
code { background: var(--code-bg); padding: 1px 5px; border-radius: 4px; overflow-wrap: anywhere; }
h3 code, h4 code { font-weight: 600; }
pre { margin: 0; background: var(--code-bg); padding: 10px 12px; border-radius: 8px; overflow-x: auto; max-width: 100%; white-space: pre; font-size: 0.78rem; line-height: 1.55; }
pre.code { white-space: pre-wrap; overflow-wrap: anywhere; }
a { color: var(--accent); }
[id] { scroll-margin-top: 5.5rem; }

/* What belongs to the page, not to the text. */
.bar, .toc, .eyebrow, .k, .badge, .tag, .count, .btn, .linkbtn, .status, th, .facts dt, .qbtn, textarea, .more > summary, .keep, .dgs, .dgh, .dgl, .cn, .choice.other, .dact, .guide { font-family: var(--font-ui); }

.bar { position: sticky; top: env(safe-area-inset-top, 0px); z-index: 5; background: var(--surface); border-bottom: 1px solid var(--line); }
.bar-in, .shell { max-width: 1180px; margin: 0 auto; padding-left: max(16px, env(safe-area-inset-left, 0px)); padding-right: max(16px, env(safe-area-inset-right, 0px)); }
.bar-in { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 14px; padding-block: 10px; font-size: 0.82rem; }
.bar-count { font-size: 0.82rem; color: var(--muted); font-variant-numeric: tabular-nums; }
.tabs { display: flex; gap: 4px; overflow-x: auto; scrollbar-width: none; max-width: 1180px; margin: 0 auto; padding: 8px max(16px, env(safe-area-inset-right, 0px)) 0 max(16px, env(safe-area-inset-left, 0px)); border-bottom: 1px solid var(--line); }
.tab { flex: none; display: inline-flex; align-items: baseline; gap: 8px; font-family: var(--font-ui); font-size: 0.82rem; font-weight: 600; color: var(--muted); background: transparent; border: 1px solid transparent; border-bottom: 0; border-radius: 8px 8px 0 0; padding: 6px 12px; cursor: pointer; }
.tab:hover { color: var(--fg); }
.tab[aria-pressed="true"] { color: var(--fg); background: var(--bg); border-color: var(--line); }
.tab .ts { font-size: 0.7rem; font-weight: 400; }
.tab.live .ts { color: var(--accent); font-weight: 600; }
.past { max-width: 1180px; margin: 0 auto; padding: 34px max(16px, env(safe-area-inset-right, 0px)) 80px max(16px, env(safe-area-inset-left, 0px)); }
.past .page { margin: 0 auto; }
.sent { border: 1px solid var(--line); border-radius: 10px; padding: 14px 16px; background: var(--surface); display: flex; flex-direction: column; gap: 10px; }
.past input, .past .dact, .past .choice.other, .past .guide, .past .gstart, .past .copycmd, .past .dgh { display: none; }
.past .choice { pointer-events: none; }
.has-tabs ~ .shell .toc { top: calc(env(safe-area-inset-top, 0px) + 7rem); }
.has-tabs ~ * [id] { scroll-margin-top: 8rem; }
.actions { display: flex; flex-wrap: wrap; gap: 8px; margin-left: auto; }
.btn { font-size: 0.82rem; font-weight: 600; border: 1px solid var(--line); background: var(--surface); color: var(--fg); border-radius: 8px; padding: 6px 12px; cursor: pointer; }
.btn.primary { background: var(--accent); border-color: var(--accent); color: var(--on-accent); }
.btn:disabled { opacity: 0.55; cursor: default; }
.linkbtn { font-size: 0.8rem; font-weight: 600; border: 0; background: none; color: var(--accent); padding: 0; cursor: pointer; text-decoration: underline; text-underline-offset: 2px; }
.cmt > .linkbtn { text-decoration: none; border: 1px solid var(--line); border-radius: 999px; padding: 3px 11px; background: var(--surface); }
.cmt > .linkbtn:hover { border-color: var(--accent); }
.btn:focus-visible, .linkbtn:focus-visible, summary:focus-visible, textarea:focus-visible, a:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 4px; }
.status { width: 100%; font-size: 0.82rem; color: var(--muted); }
.status:empty { display: none; }
.status.ok { color: var(--ok); } .status.bad { color: var(--bad); }

.shell { display: grid; grid-template-columns: 216px minmax(0, 1fr); gap: 44px; align-items: start; padding-block: 34px 80px; }
.toc { position: sticky; top: calc(env(safe-area-inset-top, 0px) + 4.5rem); max-height: calc(100vh - 6rem); overflow-y: auto; font-size: 0.8rem; line-height: 1.35; }
.toc h2 { font-family: var(--font-ui); font-size: 0.68rem; letter-spacing: 0.1em; text-transform: uppercase; color: var(--muted); margin-bottom: 8px; }
.toc ol { list-style: none; padding: 0; display: flex; flex-direction: column; gap: 1px; }
.toc li { margin: 0; }
.toc a { display: flex; justify-content: space-between; gap: 8px; padding: 4px 8px; border-radius: 6px; color: var(--fg); text-decoration: none; font-weight: 600; }
.toc .sub a { font-weight: 400; color: var(--muted); padding-left: 18px; }
.toc a:hover, .toc a.on { background: var(--accent-soft); color: var(--accent); }
.toc .n { color: var(--muted); font-weight: 400; font-variant-numeric: tabular-nums; }
.page { display: flex; flex-direction: column; gap: 48px; min-width: 0; max-width: 860px; }
header { display: flex; flex-direction: column; gap: 10px; align-items: flex-start; }
.eyebrow { font-size: 0.68rem; letter-spacing: 0.14em; text-transform: uppercase; color: var(--accent); font-weight: 600; }
.meta, .muted { color: var(--muted); }
.meta { font-size: 0.98rem; max-width: var(--measure); }
.muted p { color: inherit; }

.prose { display: flex; flex-direction: column; gap: 0.75em; min-width: 0; }
.prose > p, .prose > ul, .prose > ol, .blk > p, .grp > p, .fb > p { max-width: var(--measure); }
.prose > p { text-wrap: pretty; }
.prose li { padding-left: 0.15em; }
li > ol, li > ul { margin: 0.35em 0; }
li li + li { margin-top: 0.2em; }
.prose strong { font-weight: 700; }
.lede { font-size: 1.08rem; }
.note { color: var(--muted); font-size: 0.97rem; }

.overview, .grp, .general { display: flex; flex-direction: column; gap: 14px; min-width: 0; }
.sh { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 6px 16px; padding-bottom: 8px; border-bottom: 2px solid var(--fg); }
.count { color: var(--muted); font-weight: 400; font-size: 0.8rem; font-variant-numeric: tabular-nums; }
h2 > .count { font-size: 0.95rem; margin-left: 4px; }
.k { color: var(--muted); font-size: 0.68rem; font-weight: 700; text-transform: uppercase; letter-spacing: 0.08em; }
.badge, .tag { display: inline-block; font-size: 0.7rem; font-weight: 600; padding: 1px 8px; border-radius: 999px; white-space: nowrap; vertical-align: middle; }
.badge.ok { background: var(--ok-soft); color: var(--ok); }
.badge.warn { background: var(--warn-soft); color: var(--warn); }
.badge.bad { background: var(--bad-soft); color: var(--bad); }
.tag { border: 1px solid var(--line); color: var(--muted); font-weight: 500; }
.outcome .badge { font-size: 0.95rem; padding: 4px 12px; white-space: normal; }
.commit { font-size: 0.95rem; }

/* The numbers first. */
.facts { display: flex; flex-wrap: wrap; margin: 0; border: 1px solid var(--line); border-radius: 10px; background: var(--surface); overflow: hidden; }
.fact { flex: 1 1 auto; padding: 10px 16px 9px; margin: 0 -1px -1px 0; border-right: 1px solid var(--line); border-bottom: 1px solid var(--line); min-width: 0; }
.fact dt { font-size: 0.66rem; font-weight: 700; letter-spacing: 0.08em; text-transform: uppercase; color: var(--muted); white-space: nowrap; }
.fact dd { margin: 2px 0 0; font-size: 1.25rem; font-weight: 600; line-height: 1.25; font-variant-numeric: tabular-nums; white-space: nowrap; }
.fact dd .badge { margin-left: 4px; }

/* Folds. A closed fold is one or two lines: its title, its count, and one line of what is inside. */
summary { cursor: pointer; list-style: none; position: relative; }
summary::-webkit-details-marker { display: none; }
.blk > summary, .item > summary, details.sub > summary, .more > summary { padding-left: var(--inset); }
.blk > summary::before, .item > summary::before, details.sub > summary::before, .more > summary::before { content: ""; position: absolute; left: 0.2rem; top: 0.52rem; width: 0.42rem; height: 0.42rem; border-right: 2px solid var(--muted); border-bottom: 2px solid var(--muted); transform: rotate(-45deg); transition: transform 0.12s; }
details.sub > summary::before, .more > summary::before { top: 0.42rem; }
details[open] > summary::before { transform: rotate(45deg); }
summary:hover::before { border-color: var(--accent); }
.blk > summary, .item > summary { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
.gist { display: block; color: var(--muted); font-size: 0.95rem; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 100%; }
details[open] > summary > .gist { display: none; }
.fb { display: flex; flex-direction: column; gap: 12px; min-width: 0; padding-left: var(--inset); margin-top: 12px; }
.fb:empty { display: none; }
details > .cmt, details > .qc { margin-top: 12px; margin-left: var(--inset); }
.blk { min-width: 0; padding: 13px 0; border-bottom: 1px solid var(--line); }
.overview > .sh + .blk, .overview > .facts + .blk, .grp > .sh + .blk { padding-top: 4px; }
div.blk { display: flex; flex-direction: column; gap: 10px; }
.item, .tfile { background: var(--surface); border: 1px solid var(--line); border-radius: 10px; padding: 13px 16px; min-width: 0; }
div.item { display: flex; flex-direction: column; gap: 12px; }
.fb > .item { background: none; padding: 10px 0; border: 0; border-bottom: 1px solid var(--line); border-radius: 0; }
.fb > .item:last-child { border-bottom: 0; }
.batch-group, .cluster { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.batch-group > h3, .cluster > h3 { margin-top: 8px; }
.item.dev { border-color: var(--warn); }
div.noted { border-color: var(--accent); }
.noted > summary :is(h3, h4)::after { content: "\\25CF"; color: var(--accent); font-size: 0.6em; margin-left: 8px; vertical-align: 0.2em; }
.ih { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 10px; }
.ih > h3, .ih > h4 { min-width: 0; }
details.sub { border-top: 1px solid var(--line); padding-top: 9px; }
details.sub > summary { display: flex; align-items: baseline; gap: 8px; }
.sb { padding: 8px 0 2px var(--inset); display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.more { margin-top: 2px; }
.more > summary { color: var(--accent); font-size: 0.8rem; font-weight: 600; }
.more > summary .count { margin-left: 6px; }
.more > summary::before { border-color: var(--accent); }
.more > .prose { margin-top: 0.75em; }

.kv { display: grid; grid-template-columns: 7.5rem minmax(0, 1fr); gap: 2px 16px; align-items: baseline; }
.recs { display: flex; flex-direction: column; }
.rec { display: flex; flex-direction: column; gap: 5px; padding: 11px 0; border-bottom: 1px solid var(--line); min-width: 0; }
.rec:first-child { padding-top: 2px; }
.rec:last-child { border-bottom: 0; padding-bottom: 2px; }
.rec .prose, .pv { font-size: 0.97rem; }
.pairs { display: flex; flex-direction: column; }
.pair { display: grid; grid-template-columns: minmax(0, 5fr) minmax(0, 8fr); gap: 4px 24px; padding: 10px 0; border-bottom: 1px solid var(--line); }
.pair.ph { padding: 0 0 6px; }
.pair:last-child { border-bottom: 0; padding-bottom: 2px; }
.pk { font-weight: 600; font-size: 0.97rem; min-width: 0; }
.codes { list-style: none; padding: 0; display: flex; flex-direction: column; gap: 3px; }
.codes li { margin: 0; }

.ba { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; align-items: start; }
.ba.one { grid-template-columns: minmax(0, 1fr); }
.side { min-width: 0; display: flex; flex-direction: column; gap: 8px; padding: 12px 14px; border-radius: 8px; border: 1px solid var(--line); font-size: 0.95rem; }
.side.before { background: var(--bg); }
.side.after { border-color: var(--accent); }
.side.after > .k { color: var(--accent); }
.state { min-width: 0; display: flex; flex-direction: column; gap: 4px; }

/* Diagrams. Drawn at their own size: a wide one scrolls inside its frame, and the page never does. A new,
   changed or removed part differs by its border and by a word, not by color alone. */
.dg { margin: 0; display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.dgw { overflow-x: auto; max-width: 100%; border: 1px solid var(--line); border-radius: 10px; background: var(--bg); padding: 6px; }
.dgs { display: block; margin: 0 auto; }
.dn { cursor: pointer; outline: none; }
.dn rect { fill: var(--surface); stroke: var(--muted); stroke-width: 1.2; }
.dn.new rect { stroke: var(--ok); stroke-width: 2; }
.dn.changed rect { stroke: var(--warn); stroke-width: 2; }
.dn.removed rect { stroke: var(--bad); stroke-width: 2; stroke-dasharray: 5 4; }
.dn.hit rect { stroke: var(--accent); stroke-width: 3.2; }
.dn:focus-visible rect, .dn.sel rect { stroke: var(--accent); stroke-width: 2.6; fill: var(--accent-soft); }
.dx { fill: var(--fg); font-size: 12.5px; font-weight: 600; }
.dk { fill: var(--muted); font-size: 9.5px; font-weight: 700; letter-spacing: 0.06em; text-transform: uppercase; }
.df { fill: var(--fg); font-family: var(--font-mono); font-size: 10.5px; }
.dr { stroke: var(--line); stroke-width: 1; }
.dlife { stroke: var(--muted); stroke-width: 1; stroke-dasharray: 4 4; }
.de path { fill: none; stroke: var(--muted); stroke-width: 1.4; }
.de polygon { fill: var(--muted); }
.de.opt path { stroke-dasharray: 6 4; }
.dl { fill: var(--fg); font-size: 10.5px; }
.dlb { fill: var(--bg); }
.dg.focus .dn:not(.on), .dg.focus .de:not(.on) { opacity: 0.25; }
.de.on path, .de.picked path { stroke: var(--accent); stroke-width: 2.3; stroke-dasharray: none; }
.de.on polygon, .de.picked polygon { fill: var(--accent); }
.de.off { display: none; }
figcaption { color: var(--muted); font-size: 0.95rem; max-width: var(--measure); }
.dgh { font-size: 0.76rem; color: var(--muted); }
.dgi { display: flex; flex-direction: column; gap: 6px; align-items: flex-start; font-size: 0.95rem; padding: 10px 14px; border-left: 3px solid var(--accent); background: var(--accent-soft); border-radius: 0 8px 8px 0; max-width: var(--measure); }
.dgi:empty { display: none; }
.dgt { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 10px; }
.dgl { list-style: none; padding: 0; font-size: 0.84rem; }
/* The first screen: today and after under the title, what needs an answer, and the ways on. */
.lede-kv { display: flex; flex-direction: column; gap: 8px; width: 100%; max-width: 46rem; font-size: 1.06rem; }
.lede-kv .kv { grid-template-columns: 9.5rem minmax(0, 1fr); }
.entry { display: flex; flex-wrap: wrap; gap: 8px; }
a.btn { text-decoration: none; display: inline-block; }
.needs { display: flex; flex-direction: column; gap: 6px; padding-left: 1.4rem; max-width: var(--measure); }
.needs li { margin: 0; }
.needs a { font-weight: 600; }
.tag.chg { border-color: var(--accent); color: var(--accent); }
.places { list-style: none; padding: 0; }
.how table { width: 100%; }
.how td { padding-right: 20px; }
.th { display: none; }

/* A decision. What needs an answer has a heavy edge, and says so in words as well. */
.decision { border-left: 4px solid var(--line); }
.decision .kv, .batch-group > .kv { grid-template-columns: 9.5rem minmax(0, 1fr); }
.kv > .k { overflow-wrap: normal; }
.decision.stale, .decision.contradiction, .decision.needed { border-left-color: var(--warn); }
.decision.saved { border-left-color: var(--ok); }
.decision.deferred { border-left-style: dashed; }
.choices { display: flex; flex-direction: column; gap: 8px; max-width: var(--measure); }
.choice { display: flex; gap: 10px; align-items: flex-start; text-align: left; padding: 10px 12px; border: 1px solid var(--line); border-radius: 8px; background: var(--bg); color: var(--fg); cursor: pointer; }
.choice:hover { border-color: var(--accent); }
.choice:has(input:checked) { border-color: var(--accent); background: var(--accent-soft); }
.choice.picked { border-color: var(--ok); box-shadow: inset 4px 0 0 var(--ok); }
.choice input { margin: 0.42em 0 0; accent-color: var(--accent); }
.cx { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.cl { font-weight: 600; }
.cn { font-size: 0.74rem; font-weight: 700; border: 1px solid currentColor; border-radius: 4px; padding: 0 5px; margin-right: 3px; vertical-align: 0.1em; }
.cc { color: var(--muted); font-size: 0.95rem; }
.choice.other { font-size: 0.82rem; font-weight: 600; color: var(--accent); border-style: dashed; }
.dact { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 10px; padding-top: 4px; }
.dsaid { font-size: 0.82rem; }
.dgc { font-size: 0.95rem; border-left: 3px solid var(--accent); padding-left: 10px; max-width: var(--measure); }
.dgc:empty { display: none; }
.decision > .cmt > .linkbtn { display: none; }   /* the card has its own Comment button */
.guide { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; padding: 10px 14px; border: 1px solid var(--accent); border-radius: 10px; background: var(--accent-soft); font-size: 0.86rem; }
.gpos { font-weight: 700; margin-right: auto; }
.guided .page > :not(.dsec), .guided .toc, .guided .dsec .decision:not(.cur), .guided .dsec > .sh .toggle-all, .guided .dsec > p { display: none; }
.guided .shell { grid-template-columns: minmax(0, 1fr); }
.tw { overflow-x: auto; max-width: 100%; }
table { border-collapse: collapse; font-size: 0.95rem; }
th, td { text-align: left; vertical-align: top; padding: 6px 28px 6px 0; border-bottom: 1px solid var(--line); }
th { color: var(--muted); font-weight: 700; font-size: 0.68rem; text-transform: uppercase; letter-spacing: 0.08em; }
.num { text-align: right; font-variant-numeric: tabular-nums; }
.cmd { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; }
.test { border-top: 1px solid var(--line); padding-top: 12px; display: flex; flex-direction: column; gap: 6px; }
.test:first-child { border-top: 0; padding-top: 0; }
.test.low { border-left: 3px solid var(--bad); padding-left: 10px; }
.test.excluded .keep span { text-decoration: line-through; color: var(--muted); }
.keep { font-size: 0.86rem; font-weight: 600; cursor: pointer; }
.cmt { display: flex; flex-direction: column; gap: 6px; align-items: flex-start; }
.cmt textarea, .qc textarea { width: 100%; max-width: var(--measure); font-size: 0.88rem; line-height: 1.45; color: var(--fg); background: var(--bg); border: 1px solid var(--line); border-radius: 8px; padding: 8px 10px; resize: vertical; }
.cbox { width: 100%; display: flex; flex-direction: column; gap: 6px; }
/* A comment on selected words. The mark is drawn over the text by the browser, so the page's own markup
   never changes; one translucent color reads on both themes. */
::highlight(phrase) { background-color: rgb(255 196 0 / 0.38); }
.qbtn { position: absolute; z-index: 6; font-size: 0.8rem; font-weight: 600; border: 1px solid var(--accent); background: var(--accent); color: var(--on-accent); border-radius: 999px; padding: 4px 12px; cursor: pointer; box-shadow: 0 2px 8px rgb(0 0 0 / 0.2); }
.qc { display: flex; flex-direction: column; gap: 6px; align-items: flex-start; width: 100%; max-width: var(--measure); padding: 8px 12px; border-left: 3px solid var(--accent); background: var(--accent-soft); border-radius: 0 8px 8px 0; font-size: 0.95rem; font-weight: 400; }
.qq { font-style: italic; overflow-wrap: anywhere; }
.qc textarea { background: var(--surface); }
@media (max-width: 1040px) {
  .shell { grid-template-columns: minmax(0, 1fr); gap: 24px; }
  .toc { position: static; max-height: none; }
  .toc ol { flex-direction: row; flex-wrap: wrap; gap: 4px 6px; }
  .toc .sub { display: none; }
  .toc a { border: 1px solid var(--line); background: var(--surface); padding: 3px 10px; border-radius: 999px; }
}
@media (max-width: 720px) {
  :root { --inset: 1.15rem; }
  body { font-size: 16px; }
  h1 { font-size: 1.8rem; } h2 { font-size: 1.35rem; }
  .ba, .pair, .kv, .lede-kv .kv, .decision .kv, .batch-group > .kv { grid-template-columns: minmax(0, 1fr); }
  .how thead { display: none; }
  .how tr { display: block; padding: 8px 0; border-bottom: 1px solid var(--line); }
  .how td { display: block; border: 0; padding: 2px 0; }
  .how .th { display: block; }
  .pair.ph { display: none; }
  .item, .tfile { padding: 12px; }
  .fb { padding-left: 0; }
  details > .cmt, details > .qc { margin-left: 0; }
  /* The bar stays on screen while reading, so on a phone it must stay short. */
  .bar-in { gap: 6px 10px; padding-block: 8px; }
  #send-gist { display: none; }
  .btn { padding: 5px 10px; }
  [id] { scroll-margin-top: 7.5rem; }
  .has-tabs ~ * [id] { scroll-margin-top: 10rem; }
  .tab { padding: 5px 9px; }
}
`

// Runs in the browser. Kept as a real function so `node --check` parses it; it never touches data through
// innerHTML, and works when storage throws or the send capability never resolves.
function clientMain() {
  var D = {}
  try { D = JSON.parse(document.getElementById('review-data').textContent) || {} } catch (e) { D = {} }
  // In a review document the earlier tabs are on the same page. This script works on the tab that takes
  // comments, and on nothing else.
  var root = document.querySelector('.shell') || document
  var items = Array.isArray(D.items) ? D.items : []
  var tests = Array.isArray(D.tests) ? D.tests : []
  var asked = Array.isArray(D.decisions) ? D.decisions : []
  var state = { comments: {}, excluded: [], phrases: [], decisions: {} }
  var cards = null   // the decision cards, once they are wired
  var known = {}
  items.forEach(function (it) { known[it.id] = true; state.comments[it.id] = { text: '', stop: false } })

  try {
    var saved = JSON.parse(localStorage.getItem(D.storageKey) || 'null')
    if (saved && typeof saved === 'object') {
      var sc = saved.comments && typeof saved.comments === 'object' ? saved.comments : {}
      Object.keys(sc).forEach(function (id) {
        if (!known[id] || !sc[id]) return
        state.comments[id] = { text: typeof sc[id].text === 'string' ? sc[id].text : '', stop: sc[id].stop === true }
      })
      if (Array.isArray(saved.excluded)) state.excluded = saved.excluded.filter(function (k) { return tests.indexOf(k) >= 0 })
      var sd = saved.decisions && typeof saved.decisions === 'object' ? saved.decisions : {}
      asked.forEach(function (q) {
        var m = q && sd[q.id]
        if (!m || typeof m !== 'object') return
        var n = typeof m.saved === 'number' && Array.isArray(q.choices) && q.choices[m.saved] ? m.saved : null
        state.decisions[q.id] = { saved: n, deferred: n === null && m.deferred === true }
      })
      if (Array.isArray(saved.phrases)) {
        saved.phrases.forEach(function (p) {
          if (!p || typeof p.raw !== 'string' || !p.raw || typeof p.text !== 'string') return
          state.phrases.push({ a: Number(p.a) || 0, b: Number(p.b) || 0, raw: p.raw, text: p.text })
        })
      }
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
    state.phrases.forEach(function (p) { if (p.text.trim()) n++ })
    var t = n + (n === 1 ? ' comment' : ' comments')
    if (state.excluded.length) t += ' · ' + state.excluded.length + ' test' + (state.excluded.length === 1 ? '' : 's') + ' excluded'
    var p = payload()
    var open = 0
    var changed = 0
    p.decisions.forEach(function (d, i) {
      if (d.state === 'open' && asked[i] && asked[i].needed === true) open++
      if (d.state === 'saved' && !d.planned) changed++
    })
    if (open) t += ' · ' + open + (open === 1 ? ' decision' : ' decisions') + ' open'
    if (changed) t += ' · ' + changed + (changed === 1 ? ' decision' : ' decisions') + ' changed'
    document.getElementById('count').textContent = t
    // The send action says what it will mean to the session before it is pressed.
    var sendEl = document.getElementById('send')
    if (sendEl) sendEl.textContent = p.goAhead ? 'Send: go ahead' : 'Send: revise'
    var gist = document.getElementById('send-gist')
    if (gist) gist.textContent = p.goAhead ? 'Nothing to change.' : 'Your comments and decisions go back for a revision.'
    paintDecisions(p)
  }
  function payload() {
    return buildPayload(state, { kind: D.kind, runDir: D.runDir, batch: D.batch, tab: D.tab, items: items, decisions: asked })
  }

  // A fold or a box that holds a comment is marked, at every level, so a comment inside a closed fold is
  // not lost from view.
  var holders = Array.prototype.slice.call(root.querySelectorAll('.page details, .page div.item'))
  function markNoted() {
    holders.forEach(function (h) {
      var on = false
      var boxes = h.querySelectorAll('.cmt textarea, .qc textarea')
      for (var i = 0; i < boxes.length && !on; i++) on = !!boxes[i].value.trim()
      h.classList.toggle('noted', on)
    })
  }
  var noteTimer = null
  function noteSoon() { clearTimeout(noteTimer); noteTimer = setTimeout(markNoted, 150) }
  // Opens every fold round an element, so a jump or a new comment never lands inside a closed fold.
  function reveal(node) {
    for (var e = node; e && e !== document.body; e = e.parentElement) if (e.tagName === 'DETAILS') e.open = true
  }

  Array.prototype.forEach.call(root.querySelectorAll('.cmt[data-ci]'), function (slotEl) {
    var it = items[Number(slotEl.getAttribute('data-ci'))]
    if (!it) return
    var c = state.comments[it.id]
    var general = it.id === 'general'
    var btn = el('button', 'linkbtn', general ? 'Add a general comment' : 'Comment')
    btn.type = 'button'
    var box = el('div', 'cbox')
    var ta = el('textarea')
    ta.rows = 3
    ta.value = c.text
    ta.placeholder = general ? 'Anything else for the session' : 'Comment for the session'
    ta.setAttribute('aria-label', 'Comment on ' + it.label)
    ta.addEventListener('input', function () { c.text = ta.value; noteSoon(); count(); saveSoon() })
    box.appendChild(ta)
    var open = !!c.text
    box.hidden = !open
    btn.hidden = open
    btn.addEventListener('click', function () { box.hidden = false; btn.hidden = true; ta.focus() })
    slotEl.appendChild(btn)
    slotEl.appendChild(box)
    if (general && D.kind === 'changes') {
      var lab = el('label', 'keep')
      var cb = el('input')
      cb.type = 'checkbox'
      cb.checked = c.stop
      cb.addEventListener('change', function () { c.stop = cb.checked; count(); save() })
      lab.appendChild(cb)
      lab.appendChild(document.createTextNode(' Stop the run now'))
      slotEl.appendChild(lab)
    }
  })

  // ── a comment on selected words ──
  // Any words on the page can take a comment. The phrase is remembered by where it starts and ends in the
  // page's text, never by markup: the page's own nodes are not changed, the mark is drawn by the browser's
  // highlight registry where there is one, and every node built here gets its text through textContent.
  var pageEl = root.querySelector('.page')
  var generalSlot = root.querySelector('.general .cmt')
  var SKIP = '.cmt, .qc, .dgi, .dyn, button, textarea, script, style, title'
  var TI = { nodes: [], starts: [], text: '' }
  ;(function () {
    var w = document.createTreeWalker(pageEl, NodeFilter.SHOW_TEXT, {
      acceptNode: function (n) { return n.parentElement && n.parentElement.closest(SKIP) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT },
    })
    var n
    while ((n = w.nextNode())) { TI.nodes.push(n); TI.starts.push(TI.text.length); TI.text += n.nodeValue }
  })()

  // Where a selection edge falls in the page's text. An edge between elements counts as the first text at or after it.
  function offsetOf(container, offset) {
    if (container.nodeType === 3) {
      var i = TI.nodes.indexOf(container)
      if (i >= 0) return TI.starts[i] + offset
    }
    var point = document.createRange()
    try { point.setStart(container, offset) } catch (e) { return -1 }
    point.collapse(true)
    for (var k = 0; k < TI.nodes.length; k++) {
      if (point.comparePoint(TI.nodes[k], 0) >= 0) return TI.starts[k]
    }
    return TI.text.length
  }
  function rangeOf(a, b) {
    function locate(pos, end) {
      for (var i = TI.nodes.length - 1; i >= 0; i--) {
        if (TI.starts[i] < pos || (!end && TI.starts[i] === pos)) return { node: TI.nodes[i], off: Math.min(pos - TI.starts[i], TI.nodes[i].nodeValue.length) }
      }
      return null
    }
    var s = locate(a, false), e = locate(b, true)
    if (!s || !e) return null
    var r = document.createRange()
    try { r.setStart(s.node, s.off); r.setEnd(e.node, e.off) } catch (err) { return null }
    return r
  }
  // The words as a reader sees them: text from two blocks is joined with a space, not run together.
  function blockOf(n) { return n.parentElement ? n.parentElement.closest('p, li, pre, td, th, h1, h2, h3, h4, summary, tspan, text, div') : null }
  function quoteOf(a, b) {
    var out = '', prev = null
    for (var i = 0; i < TI.nodes.length; i++) {
      var s = TI.starts[i], n = TI.nodes[i], e = s + n.nodeValue.length
      if (e <= a) continue
      if (s >= b) break
      if (prev && blockOf(prev) !== blockOf(n)) out += ' '
      out += n.nodeValue.slice(Math.max(a, s) - s, Math.min(b, e) - s)
      prev = n
    }
    return out.replace(/\s+/g, ' ').trim()
  }
  // The item a phrase sits in: the nearest box that has a comment slot of its own; failing that, its section.
  function scopeOf(node) {
    var e = node.nodeType === 1 ? node : node.parentElement
    var title = ''
    while (e && e !== pageEl) {
      for (var i = 0; i < e.children.length; i++) {
        var ch = e.children[i]
        if (ch.classList.contains('cmt') && ch.hasAttribute('data-ci')) {
          var it = items[Number(ch.getAttribute('data-ci'))]
          if (it) return { id: it.id, label: it.label, slot: ch }
        }
      }
      if (!title && (e.tagName === 'SECTION' || e.tagName === 'DETAILS')) {
        var h = e.querySelector('h2, h3, h4')
        if (h && h.firstChild) title = String(h.firstChild.textContent || '').trim()
      }
      e = e.parentElement
    }
    return { id: 'general', label: title || 'General comment', slot: generalSlot }
  }
  // The block a comment card goes under. Never inside a list, a table, a heading row or a label.
  function hostOf(node) {
    var e = node.nodeType === 1 ? node : node.parentElement
    if (!e) return null
    var sum = e.closest('summary')
    if (sum && pageEl.contains(sum)) { sum.parentNode.open = true; return sum }
    var b = e.closest('.dg, p, pre, ul, ol, .tw, .rec, .pair, .kv, .ih, .sh, .cmd, .facts, h1, h2, h3, h4')
    if (!b || !pageEl.contains(b) || b === pageEl) return null
    while (b.parentElement && b.parentElement !== pageEl && b.parentElement.matches('li, ul, ol, .ih, .sh, .tw, label, h1, h2, h3, h4')) b = b.parentElement
    return b
  }

  var marks = []
  var HL = null
  try {
    if (window.CSS && CSS.highlights && typeof Highlight === 'function') { HL = new Highlight(); CSS.highlights.set('phrase', HL) }
  } catch (e) { HL = null }
  function paintMarks() {
    if (!HL) return
    HL.clear()
    marks.forEach(function (m) { if (m.range) HL.add(m.range) })
  }

  function place(p, focus) {
    var at = TI.text.slice(p.a, p.b) === p.raw ? p.a : TI.text.indexOf(p.raw)
    var range = at < 0 ? null : rangeOf(at, at + p.raw.length)
    if (range) { p.a = at; p.b = at + p.raw.length }
    var scope = range ? scopeOf(range.startContainer) : { id: 'general', label: 'General comment', slot: generalSlot }
    p.id = scope.id
    p.label = scope.label
    p.quote = range ? quoteOf(p.a, p.b) : p.raw.replace(/\s+/g, ' ').trim()

    var card = el('div', 'qc')
    card.appendChild(el('div', 'qq', p.quote.length > 200 ? p.quote.slice(0, 197) + '…' : p.quote))
    if (!range) card.appendChild(el('div', 'muted', 'These words are no longer on the page. The comment is still sent.'))
    var ta = el('textarea')
    ta.rows = 2
    ta.value = p.text
    ta.placeholder = 'Comment on these words'
    ta.setAttribute('aria-label', 'Comment on the words: ' + p.quote.slice(0, 80))
    ta.addEventListener('input', function () { p.text = ta.value; noteSoon(); count(); saveSoon() })
    var rm = el('button', 'linkbtn', 'Remove')
    rm.type = 'button'
    rm.addEventListener('click', function () {
      state.phrases = state.phrases.filter(function (x) { return x !== p })
      marks = marks.filter(function (m) { return m.p !== p })
      if (card.parentNode) card.parentNode.removeChild(card)
      paintMarks(); markNoted(); count(); save()
    })
    card.appendChild(ta)
    card.appendChild(rm)

    var host = range ? hostOf(range.endContainer) : null
    if (host && host.parentNode) host.parentNode.insertBefore(card, host.nextSibling)
    else if (scope.slot && scope.slot.parentNode) scope.slot.parentNode.insertBefore(card, scope.slot)
    else pageEl.appendChild(card)
    marks.push({ p: p, range: range })
    paintMarks()
    if (focus) { reveal(card); ta.focus() }
  }
  state.phrases.forEach(function (p) { place(p, false) })
  markNoted()
  count()

  var qbtn = el('button', 'qbtn', 'Comment on selection')
  qbtn.type = 'button'
  qbtn.hidden = true
  document.body.appendChild(qbtn)
  var pending = null
  function selectable(n) {
    var e = n.nodeType === 1 ? n : n.parentElement
    return !!e && pageEl.contains(e) && !e.closest(SKIP)
  }
  function readSelection() {
    pending = null
    var sel = window.getSelection ? window.getSelection() : null
    if (sel && sel.rangeCount && !sel.isCollapsed) {
      var r = sel.getRangeAt(0)
      if (selectable(r.startContainer) && pageEl.contains(r.endContainer)) {
        var a = offsetOf(r.startContainer, r.startOffset)
        var b = offsetOf(r.endContainer, r.endOffset)
        while (a >= 0 && a < b && /\s/.test(TI.text.charAt(a))) a++
        while (b > a && /\s/.test(TI.text.charAt(b - 1))) b--
        // Two characters at least; a whole block has a comment box of its own.
        if (a >= 0 && b - a >= 2 && b - a <= 600) {
          var rects = r.getClientRects()
          var box = rects.length ? rects[rects.length - 1] : r.getBoundingClientRect()
          pending = { a: a, b: b }
          qbtn.hidden = false
          var left = Math.max(8, Math.min(box.left, document.documentElement.clientWidth - qbtn.offsetWidth - 8))
          qbtn.style.top = (box.bottom + window.pageYOffset + 6) + 'px'
          qbtn.style.left = (left + window.pageXOffset) + 'px'
        }
      }
    }
    if (!pending) qbtn.hidden = true
  }
  var selTimer = null
  document.addEventListener('selectionchange', function () { clearTimeout(selTimer); selTimer = setTimeout(readSelection, 200) })
  qbtn.addEventListener('mousedown', function (e) { e.preventDefault() })   // a press must not drop the selection
  qbtn.addEventListener('click', function () {
    if (!pending) return
    var p = { a: pending.a, b: pending.b, raw: TI.text.slice(pending.a, pending.b), text: '' }
    pending = null
    qbtn.hidden = true
    var sel = window.getSelection ? window.getSelection() : null
    if (sel) sel.removeAllRanges()
    state.phrases.push(p)
    place(p, true)
    count(); save()
  })

  Array.prototype.forEach.call(root.querySelectorAll('input[data-ti]'), function (cb) {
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

  count()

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

  // ── diagrams ──
  // Pressing a part marks it and what it is joined to, and says in words what each arrow does. A choice
  // being looked at shows its own arrows and hides the arrows of the other choices; nothing moves.
  var dgs = Array.isArray(D.diagrams) ? D.diagrams : []
  var figs = {}
  Array.prototype.forEach.call(root.querySelectorAll('figure.dg[data-dg]'), function (fig) {
    var k = Number(fig.getAttribute('data-dg'))
    var info = dgs[k]
    if (!info) return
    var nodeEls = fig.querySelectorAll('[data-n]')
    var edgeEls = fig.querySelectorAll('[data-e]')
    var panel = fig.querySelector('.dgi')
    var sel = -1
    var choice = 0
    function shown(e) { return !e.choice || !choice || e.choice === choice }
    function paint(at) {
      var near = {}
      if (at >= 0) {
        near[at] = true
        info.edges.forEach(function (e) {
          if (!shown(e)) return
          if (e.from === at) near[e.to] = true
          if (e.to === at) near[e.from] = true
        })
      }
      fig.classList.toggle('focus', at >= 0)
      Array.prototype.forEach.call(nodeEls, function (n) {
        var i = Number(n.getAttribute('data-n'))
        n.classList.toggle('on', at >= 0 && near[i] === true)
        n.classList.toggle('sel', i === sel)
      })
      Array.prototype.forEach.call(edgeEls, function (g) {
        var e = info.edges[Number(g.getAttribute('data-e'))]
        if (!e) return
        g.classList.toggle('on', at >= 0 && shown(e) && (e.from === at || e.to === at))
        g.classList.toggle('off', !shown(e))
        g.classList.toggle('picked', choice > 0 && e.choice === choice)
      })
    }
    function describe() {
      while (panel.firstChild) panel.removeChild(panel.firstChild)
      var n = sel >= 0 ? info.nodes[sel] : null
      if (!n) return
      var head = el('div', 'dgt')
      head.appendChild(el('strong', '', n.label))
      if (n.tag) head.appendChild(el('span', 'tag', n.tag))
      panel.appendChild(head)
      if (n.note) panel.appendChild(el('p', '', n.note))
      var list = el('ul', 'dgl')
      info.edges.forEach(function (e) {
        if (!shown(e)) return
        var says = e.label ? ': ' + e.label : ''
        if (e.from === sel && info.nodes[e.to]) list.appendChild(el('li', '', '\u2192 ' + info.nodes[e.to].label + says))
        else if (e.to === sel && info.nodes[e.from]) list.appendChild(el('li', '', '\u2190 ' + info.nodes[e.from].label + says))
      })
      if (list.firstChild) panel.appendChild(list)
      ;(Array.isArray(n.links) ? n.links : []).forEach(function (l) {
        var a = el('a', 'linkbtn', 'Go to ' + l.text)
        a.setAttribute('href', '#' + l.id)
        panel.appendChild(a)
      })
    }
    function pick(i) { sel = sel === i ? -1 : i; paint(sel); describe() }
    Array.prototype.forEach.call(nodeEls, function (n) {
      var i = Number(n.getAttribute('data-n'))
      n.addEventListener('click', function () { pick(i) })
      n.addEventListener('keydown', function (ev) { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); pick(i) } })
      n.addEventListener('mouseenter', function () { paint(i) })
      n.addEventListener('mouseleave', function () { paint(sel) })
    })
    var capEl = fig.querySelector('.dgc')
    figs[k] = { choose: function (c, said) { choice = c; if (capEl) capEl.textContent = c ? said || '' : ''; paint(sel); describe() } }
  })

  // ── decisions ──
  // Picking a choice only previews it: the card's picture shows that choice's arrows and hides the arrows
  // of the other choices. "Save decision" records it, "Defer" sets the question aside; both can be undone.
  var LETTERS = 'ABCDEFGH'
  var dn = document.getElementById('dn')
  cards = []
  Array.prototype.forEach.call(root.querySelectorAll('.decision[data-d]'), function (card) {
    var k = Number(card.getAttribute('data-d'))
    var q = asked[k]
    if (!q) return
    var radios = card.querySelectorAll('input[data-c]')
    var saveBtn = card.querySelector('.dsave')
    var deferBtn = card.querySelector('.ddefer')
    var undoBtn = card.querySelector('.dundo')
    var stateEl = card.querySelector('.dstate')
    var saidEl = card.querySelector('.dsaid')
    var fig = card.querySelector('figure.dg[data-dg]')
    var api = fig ? figs[Number(fig.getAttribute('data-dg'))] : null
    var slotEl = null
    for (var i = 0; i < card.children.length; i++) if (card.children[i].classList.contains('cmt')) slotEl = card.children[i]
    var hasPlanned = false
    ;(Array.isArray(q.choices) ? q.choices : []).forEach(function (c) { if (c && c.planned === true) hasPlanned = true })
    var pre = 0
    function mine() {
      if (!state.decisions[q.id]) state.decisions[q.id] = { saved: null, deferred: false }
      return state.decisions[q.id]
    }
    function preview(c) {
      pre = c
      var said = ''
      Array.prototype.forEach.call(radios, function (r) {
        var on = Number(r.getAttribute('data-c')) === c
        r.checked = on
        if (!on) return
        var lab = r.closest('.choice')
        var cc = lab ? lab.querySelector('.cc') : null
        said = 'Choice ' + LETTERS.charAt(c - 1) + (cc ? ': ' + cc.textContent : '')
      })
      if (api) api.choose(c, said)
    }
    function paint(d) {
      var m = mine()
      var has = typeof m.saved === 'number'
      Array.prototype.forEach.call(radios, function (r) {
        var lab = r.closest('.choice')
        if (lab) lab.classList.toggle('picked', has && Number(r.getAttribute('data-c')) === m.saved + 1)
      })
      card.classList.toggle('saved', d.state === 'saved')
      card.classList.toggle('deferred', d.state === 'deferred')
      saveBtn.disabled = !pre || (has && m.saved === pre - 1)
      saveBtn.textContent = pre ? 'Save decision: ' + LETTERS.charAt(pre - 1) : 'Save decision'
      deferBtn.disabled = d.state === 'deferred'
      undoBtn.hidden = d.state === 'open'
      var word = d.state === 'saved' ? 'Saved: ' + LETTERS.charAt(m.saved) : d.state === 'deferred' ? 'Deferred' : ''
      stateEl.textContent = word
      stateEl.hidden = !word
      saidEl.textContent = d.state === 'saved'
        ? (d.planned ? 'Saved. The document already follows this choice.' : 'Saved. This asks for a revision.')
        : d.state === 'deferred'
          ? (hasPlanned ? 'Deferred. The document keeps its present choice.' : 'Deferred. No choice is written in yet, so this asks for a revision.')
          : ''
      return word
    }
    Array.prototype.forEach.call(radios, function (r) {
      r.addEventListener('change', function () { if (r.checked) { preview(Number(r.getAttribute('data-c'))); count() } })
    })
    saveBtn.addEventListener('click', function () {
      if (!pre) return
      var m = mine()
      m.saved = pre - 1
      m.deferred = false
      count(); save()
    })
    deferBtn.addEventListener('click', function () { var m = mine(); m.saved = null; m.deferred = true; count(); save() })
    undoBtn.addEventListener('click', function () { var m = mine(); m.saved = null; m.deferred = false; preview(0); count(); save() })
    function comment(hint) {
      if (!slotEl) return
      var b = slotEl.querySelector('.linkbtn')
      var ta = slotEl.querySelector('textarea')
      if (ta && hint) ta.placeholder = hint
      if (b && !b.hidden) b.click()
      else if (ta) ta.focus()
    }
    card.querySelector('.dcomment').addEventListener('click', function () { comment('') })
    card.querySelector('.dother').addEventListener('click', function () { comment('Describe the approach you want') })
    var first = mine()
    if (typeof first.saved === 'number') preview(first.saved + 1)
    cards[k] = { el: card, paint: paint }
  })
  function paintDecisions(p) {
    if (!cards) return
    var open = 0
    var words = []
    p.decisions.forEach(function (d, i) {
      if (d.state === 'open' && asked[i] && asked[i].needed === true) open++
      words[i] = cards[i] ? cards[i].paint(d) : ''
    })
    Array.prototype.forEach.call(root.querySelectorAll('.nstate[data-d]'), function (s) {
      var w = words[Number(s.getAttribute('data-d'))] || ''
      s.textContent = w
      s.hidden = !w
    })
    if (dn) dn.textContent = open ? open + ' open' : String(asked.length)
  }

  // Guided review: one decision on the screen at a time, in order of consequence.
  var guide = root.querySelector('.guide')
  var cur = -1
  function showGuide(i) {
    var on = !!guide && i >= 0 && !!cards[i]
    cur = on ? i : -1
    document.body.classList.toggle('guided', on)
    if (guide) guide.hidden = !on
    cards.forEach(function (c, j) { if (c) c.el.classList.toggle('cur', on && j === i) })
    if (!on) return
    cards[i].el.open = true
    guide.querySelector('.gpos').textContent = 'Decision ' + (i + 1) + ' of ' + cards.length
    guide.querySelector('.gback').disabled = i === 0
    guide.querySelector('.gnext').textContent = i === cards.length - 1 ? 'Done' : 'Next'
    window.scrollTo(0, 0)
  }
  if (guide && cards.length) {
    Array.prototype.forEach.call(root.querySelectorAll('.gstart'), function (b) {
      b.addEventListener('click', function () {
        var p = payload()
        var start = 0
        for (var i = 0; i < p.decisions.length; i++) {
          if (p.decisions[i].state === 'open' && asked[i] && asked[i].needed === true) { start = i; break }
        }
        showGuide(start)
      })
    })
    guide.querySelector('.gback').addEventListener('click', function () { if (cur > 0) showGuide(cur - 1) })
    guide.querySelector('.gnext').addEventListener('click', function () {
      if (cur < cards.length - 1) { showGuide(cur + 1); return }
      showGuide(-1)
      window.scrollTo(0, 0)
      setStatus('You have seen every decision. Send when you are ready.', 'ok')
    })
    guide.querySelector('.gexit').addEventListener('click', function () {
      var at = cards[cur]
      showGuide(-1)
      if (at) at.el.scrollIntoView()
    })
  }
  count()

  // "Open all" opens every fold in its own section; the one in the page header opens the whole page.
  Array.prototype.forEach.call(root.querySelectorAll('.toggle-all'), function (b) {
    b.addEventListener('click', function () {
      var scope = b.closest('section') || pageEl
      var open = b.textContent === 'Open all'
      Array.prototype.forEach.call(scope.querySelectorAll('details'), function (d) { d.open = open })
      b.textContent = open ? 'Close all' : 'Open all'
    })
  })

  // A link to a place on the page opens the folds round that place before the browser scrolls to it.
  document.addEventListener('click', function (ev) {
    var a = ev.target && ev.target.closest ? ev.target.closest('a[href^="#"]') : null
    var target = a ? document.getElementById(a.getAttribute('href').slice(1)) : null
    // A place outside the decision on screen ends the guided review, or the jump would land on nothing.
    if (target && cur >= 0 && !(cards[cur] && cards[cur].el.contains(target))) showGuide(-1)
    if (target) reveal(target)
  })

  // The contents list shows where the reader is.
  var spots = []
  Array.prototype.forEach.call(root.querySelectorAll('.toc a[href^="#"]'), function (a) {
    var t = document.getElementById(a.getAttribute('href').slice(1))
    if (t) spots.push({ a: a, t: t })
  })
  var spyQueued = false
  function spy() {
    spyQueued = false
    var cur = null
    spots.forEach(function (s) { if (s.t.getBoundingClientRect().top <= 200) cur = s })
    spots.forEach(function (s) { s.a.classList.toggle('on', s === cur) })
  }
  window.addEventListener('scroll', function () {
    if (spyQueued) return
    spyQueued = true
    if (window.requestAnimationFrame) window.requestAnimationFrame(spy)
    else setTimeout(spy, 50)
  }, { passive: true })
  spy()

  Array.prototype.forEach.call(root.querySelectorAll('.copycmd'), function (b) {
    b.addEventListener('click', function () {
      var code = b.parentNode.querySelector('code')
      copyText(code ? code.textContent : '', function (ok) { b.textContent = ok ? 'Copied' : 'Copy blocked' })
    })
  })

  // Send needs the host's shared store. Until it answers, the page is already usable through Copy.
  // Where the host can also pass a comment to the session, Send tells the session by itself, so one press
  // is the whole hand-back. Where it cannot, the reader says "sent" in the session.
  var sendBtn = document.getElementById('send')
  var hint = document.getElementById('hint')
  var db = null
  var notes = null
  function noSend() { sendBtn.hidden = true; hint.hidden = false }
  function plural(n, word) { return n + ' ' + word + (n === 1 ? '' : 's') }
  // One sentence for the session. The review itself is in the shared store.
  function noteFor(p) {
    var what = p.kind + ' review' + (typeof p.batch === 'number' ? ', batch ' + p.batch : '')
    if (p.goAhead) return 'Review sent from the page (' + what + '): go ahead. Nothing to change. The record is in the database of this artifact at responses/latest.'
    var answered = 0
    p.decisions.forEach(function (d) { if (d.state !== 'open') answered++ })
    var bits = [plural(p.comments.length, 'comment')]
    if (answered) bits.push(plural(answered, 'decision'))
    if (p.excludedTests.length) bits.push(plural(p.excludedTests.length, 'excluded test'))
    return 'Review sent from the page (' + what + '): revise. ' + bits.join(', ') + '. Read the database of this artifact at responses/latest.'
  }
  function tell(p, anchor) {
    function byHand() { setStatus('Sent. Tell the session: sent', 'ok') }
    if (!notes || !anchor) { byHand(); return }
    try {
      Promise.resolve(notes.sendToClaude({ anchor: anchor, text: noteFor(p) })).then(function () {
        setStatus('Sent. The session starts in less than a minute. If it does not, type "sent" there.', 'ok')
      }, byHand)
    } catch (e) { byHand() }
  }
  sendBtn.addEventListener('click', function () {
    if (!db) return
    sendBtn.disabled = true
    setStatus('Sending.')
    function failed(e) { setStatus('Not sent: ' + errText(e) + '. Copy, then paste into the session.', 'bad') }
    try {
      var p = payload()
      var anchor = null
      var ready = [Promise.resolve(db.doc('responses/latest').set(p))]
      if (notes) {
        // Asked in the same press as the write: the host takes a comment for the session only from a press.
        ready.push(Promise.resolve(notes.canSendToClaude()).then(function (can) {
          return can === 'available' ? notes.anchorFor(root.querySelector('.page h1') || sendBtn) : null
        }).then(function (a) { anchor = a || null }, function () { anchor = null }))
      }
      Promise.all(ready).then(function () { tell(p, anchor) }, failed).then(function () { sendBtn.disabled = false })
    } catch (e) {
      sendBtn.disabled = false
      failed(e)
    }
  })
  try {
    if (window.claude && typeof window.claude.use === 'function') {
      // The artifact viewer blocks a file save that a page starts, so the action is not offered there.
      document.getElementById('download').hidden = true
      sendBtn.disabled = true
      Promise.resolve(window.claude.use('comments')).then(function (c) {
        notes = c && typeof c.sendToClaude === 'function' && typeof c.canSendToClaude === 'function' && typeof c.anchorFor === 'function' ? c : null
      }, function () { notes = null })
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
// A short, stable mark of a document's content.
function revOf(v) {
  const s = JSON.stringify(v ?? null)
  let h = 5381
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0
  return h.toString(36)
}

const jsonForScript = (v) => JSON.stringify(v)
  .replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026')
  .replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')

// `doc` is set when the page is the live tab of a review document: its tab number, the tab strip, and the
// earlier tabs.
export function renderPage({ kind, runDir = '', batch = null, data = {}, standalone = false, title, doc = null } = {}) {
  if (!KINDS.includes(kind)) throw new Error(`unknown kind: ${kind}`)
  const d = obj(data)
  const b = num(batch)
  const { items, refs, ctx, overview, body, title: docTitle = '', lede = '' } = layout(kind, d, b)
  // The page is named after the feature when the document gives it a name.
  const pageTitle = txt(title).trim() || docTitle || TITLES[kind]
  const dir = txt(runDir)

  const metaBits = [`${kind} review`]
  if (dir) metaBits.push(`run ${path.basename(dir)}`)
  const bl = kind === 'changes' ? batchLine(d.changes, b) : b !== null ? `Batch ${b}` : ''
  if (bl) metaBits.push(bl)

  // The contents list names every section in page order. Titles are fixed text; ids are counters.
  const tocRows = [{ id: 'overview', title: 'Overview' }, ...ctx.toc, { id: 'general', title: 'General comment' }]
  const contents = `<nav class="toc" aria-label="Contents"><h2>Contents</h2><ol>${tocRows.map((t) => `<li${t.sub ? ' class="sub"' : ''}><a href="#${t.id}"><span>${esc(t.title)}</span>${t.live ? `<span class="n" id="dn">${esc(t.live)}</span>` : t.count === null || t.count === undefined ? '' : `<span class="n">${esc(t.count)}</span>`}</a></li>`).join('')}</ol></nav>`

  const tests = arr(obj(d.changes).tests).map(testKey)
  const embedded = {
    kind, runDir: dir, batch: b, tab: doc ? num(doc.tab) : null, items: items.map(({ id, label }) => ({ id, label })),
    tests: kind === 'changes' ? tests : [],
    diagrams: ctx.diagrams,
    decisions: decisionMeta(kind, d),
    // A revised document is a new review: drafts and saved choices from the earlier version do not come back.
    storageKey: `masterdevs-review:${kind}:${dir}:${b ?? ''}:${revOf(d[kind])}`,
  }

  const content = `
<div class="bar${doc ? ' has-tabs' : ''}">${doc ? doc.strip : ''}<div class="bar-in">
  <span class="bar-count" id="count" aria-live="polite">0 comments</span>
  <span class="muted" id="send-gist"></span>
  <div class="actions">
    <button type="button" class="btn primary" id="send">Send</button>
    <button type="button" class="btn" id="copy">Copy</button>
    <button type="button" class="btn" id="download">Download</button>
  </div>
  <span class="muted" id="hint" hidden>Copy, then paste into the session</span>
  <p class="status" id="status" aria-live="polite"></p>
</div></div>
<div class="shell">
${contents}
<div class="page">
<header>
  <span class="eyebrow">masterdevs · ${esc(metaBits.join(' · '))}</span>
  <h1>${esc(pageTitle)}</h1>
  ${lede ? `<div class="lede-kv">${lede}</div>` : ''}
  <p class="meta">Select any words on the page to comment on them, or press Comment on a part. Send with nothing to change is the go-ahead.</p>
  ${TOGGLE}
</header>
<section class="overview" id="overview"><div class="sh"><h2>Overview</h2></div>${overview}${slot(ctx, 'overview')}</section>
${body}
<section class="general" id="general"><div class="sh"><h2>General comment</h2></div>${slot(ctx, refs.general)}</section>
</div>
</div>
${doc ? doc.past : ''}
<script type="application/json" id="review-data">${jsonForScript(embedded)}</script>
`
  const script = `<script>\n"use strict";\n${buildPayload.toString()}\n(${clientMain.toString()})();${doc ? `\n(${clientTabs.toString()})();` : ''}\n</script>`
  return wrapDoc(pageTitle, content, script, standalone)
}

// ── the review document of a worktree ───────────────────────────────────────
// One document holds every review of a worktree, one tab for each: a design, a plan, each batch of
// changes, and each revision of any of them. One tab at most waits for an answer. Every other tab is a
// review that is closed, kept as it was read, with what the reader sent back. So the document is also the
// record of what was reviewed, and what was passed from the summary without a review.
const TAB_WORDS = { design: 'Design', plan: 'Plan', changes: 'Changes' }
function tabLabels(tabs) {
  const runs = [...new Set(tabs.map((t) => txt(t.run)))]
  const seen = new Map()
  return tabs.map((t) => {
    const base = t.kind === 'changes' && num(t.batch) !== null ? `Batch ${num(t.batch)} changes` : TAB_WORDS[t.kind]
    const key = `${txt(t.run)}:${t.kind}:${num(t.batch) ?? ''}`
    const k = (seen.get(key) || 0) + 1
    seen.set(key, k)
    // A second run in the same worktree adds its tabs to the same document, so each tab names its run.
    return `${runs.length > 1 ? `Run ${runs.indexOf(txt(t.run)) + 1} · ` : ''}${base}${k === 1 ? '' : ` · ${k}`}`
  })
}

// An earlier tab shares the page with the tab that takes comments. Its ids get a prefix so that no link
// lands in the wrong tab, and it loses every hook the page script looks for, so nothing in it can be
// answered. Attribute values are counters and fixed words, never text from the document, and the text
// itself is escaped, so these patterns only ever match markup this file wrote.
const freeze = (html, n) => html
  .replace(/ data-[a-z]+="[^"]*"/g, '')
  .replace(/ (id|for|name|aria-labelledby|aria-controls)="([^"]+)"/g, (m, a, v) => ` ${a}="t${n}-${v}"`)
  .replace(/ href="#([^"]+)"/g, (m, v) => ` href="#t${n}-${v}"`)
  .replace(/="url\(#([^)"]+)\)"/g, (m, v) => `="url(#t${n}-${v})"`)

const many = (n, one, more = `${one}s`) => `${n} ${n === 1 ? one : more}`

// What the reader sent back on an earlier tab, or that they went past it.
function sentBlock(t) {
  if (t.reviewed === false) return `<div class="sent"><p><span class="tag">Not reviewed</span> ${esc('You proceeded from the summary in the session. This page was not opened for review.')}</p></div>`
  if (!t.answer || typeof t.answer !== 'object') return `<div class="sent"><p><span class="tag">No answer</span> ${esc('No answer from the page is recorded for this version. A later version replaced it, or you answered in the session.')}</p></div>`
  const a = obj(t.answer)
  const comments = arr(a.comments).map(obj).filter((c) => txt(c.text).trim() || c.stop === true)
  const decided = arr(a.decisions).map(obj).filter((x) => ['saved', 'deferred'].includes(txt(x.state)))
  const excluded = strs(a.excludedTests)
  const when = txt(a.sentAt).slice(0, 10)
  const head = a.goAhead === true ? 'You sent the go-ahead.' : `You asked for a revision: ${many(comments.length, 'comment')}, ${many(decided.length, 'decision')}.`
  const rows = [
    ...comments.map((c) => rec(inline(txt(c.label) || 'Comment'), c.stop === true ? badge('Stop the run', 'bad') : '', `${field('On the words', c.quote)}${prose(c.text)}`)),
    ...decided.map((x) => rec(inline(txt(x.label) || 'Decision'), `<span class="tag">${esc(txt(x.state) === 'saved' ? 'Saved' : 'Deferred')}</span>`, field('Choice', x.choice))),
    ...(excluded.length ? [rec(esc(`${many(excluded.length, 'test')} excluded`), '', codes(excluded))] : []),
  ]
  return `<div class="sent"><p><span class="tag">Sent${when ? ` ${esc(when)}` : ''}</span> ${esc(head)}</p>${recs(rows)}</div>`
}

function pastTab(t, label, shown) {
  const { overview, body, title: docTitle = '', lede = '' } = layout(t.kind, obj(t.data), num(t.batch), true)
  const when = txt(t.at).slice(0, 10)
  const inner = `<header><span class="eyebrow">masterdevs · ${esc(label)}${when ? ` · ${esc(when)}` : ''} · read-only</span><h1>${esc(docTitle || TITLES[t.kind])}</h1>${lede ? `<div class="lede-kv">${lede}</div>` : ''}${TOGGLE}</header>${sentBlock(t)}<section class="overview"><div class="sh"><h2>Overview</h2></div>${overview}</section>${body}`
  return `<section class="past" id="tab-${num(t.n)}"${shown ? '' : ' hidden'}><div class="page">${freeze(inner, num(t.n))}</div></section>`
}

// The tabs are the only script an earlier tab needs: they show one tab and hide the others.
function clientTabs() {
  var tabs = Array.prototype.slice.call(document.querySelectorAll('.tabs .tab'))
  var live = document.querySelector('.shell')
  var liveBar = document.querySelector('.bar-in')
  function show(n) {
    var past = false
    tabs.forEach(function (t) { t.setAttribute('aria-pressed', t.getAttribute('data-tab') === n ? 'true' : 'false') })
    Array.prototype.forEach.call(document.querySelectorAll('.past'), function (p) {
      var on = p.id === 'tab-' + n
      p.hidden = !on
      if (on) past = true
    })
    if (live) live.hidden = past
    if (liveBar) liveBar.hidden = past
    window.scrollTo(0, 0)
  }
  tabs.forEach(function (t) { t.addEventListener('click', function () { show(t.getAttribute('data-tab')) }) })
  // An earlier tab can still be read in full: its folds open, and a link opens the folds round its target.
  Array.prototype.forEach.call(document.querySelectorAll('.past .toggle-all'), function (b) {
    b.addEventListener('click', function () {
      var open = b.textContent === 'Open all'
      Array.prototype.forEach.call(b.closest('.past').querySelectorAll('details'), function (d) { d.open = open })
      b.textContent = open ? 'Close all' : 'Open all'
    })
  })
  document.addEventListener('click', function (ev) {
    var a = ev.target && ev.target.closest ? ev.target.closest('.past a[href^="#"]') : null
    var target = a ? document.getElementById(a.getAttribute('href').slice(1)) : null
    for (var e = target; e && e !== document.body; e = e.parentElement) if (e.tagName === 'DETAILS') e.open = true
  })
}

const wrapDoc = (pageTitle, content, script, standalone) => {
  // The second line promises the host that the side gutter clears a system bar (the two max() paddings in CSS).
  const head = `<title>${esc(pageTitle)}</title>\n<meta name="claude:viewport-fit-sides" content="cover">\n<style>${CSS}</style>`
  if (!standalone) return `${head}\n${content}${script}\n`
  return `<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n${head}\n</head>\n<body>\n${content}${script}\n</body>\n</html>\n`
}

// `tabs` is every review of the worktree in the order it was made: {n, kind, batch, run, runDir, at,
// reviewed, closed, answer, data}. A tab waits for an answer unless the reader went past it
// (`reviewed: false`), answered in the session while it was open (`closed`), or already answered. The
// newest tab that waits takes the comments. It is not always the last tab: a batch that completes while an
// earlier batch is under review adds its tab after it, and must not end that review.
export function renderDoc({ tabs = [], standalone = false } = {}) {
  const list = arr(tabs).map(obj).filter((t) => KINDS.includes(t.kind) && num(t.n) !== null)
  if (!list.length) throw new Error('the review document has no tabs')
  const labels = tabLabels(list)
  const last = list[list.length - 1]
  const live = list.slice().reverse().find((t) => t.reviewed !== false && t.closed !== true && !t.answer) || null
  const shown = live || last
  const stateOf = (t) => (t === live ? 'Waiting for you' : t.reviewed === false ? 'Not reviewed' : t.answer ? 'Sent' : 'No answer')
  // The tab that waits is first, where the eye starts; the others follow, newest first.
  const button = (t) => `<button type="button" class="tab${t === live ? ' live' : ''}" data-tab="${num(t.n)}" aria-pressed="${t === shown}">${esc(labels[list.indexOf(t)])}<span class="ts">${esc(stateOf(t))}</span></button>`
  const strip = `<nav class="tabs" aria-label="Reviews of this worktree">${(live ? [live] : []).concat(list.filter((t) => t !== live).reverse()).map(button).join('')}</nav>`
  const past = list.map((t, i) => (t === live ? '' : pastTab(t, labels[i], t === shown))).join('')
  if (live) return renderPage({ kind: live.kind, runDir: txt(live.runDir), batch: num(live.batch), data: obj(live.data), standalone, doc: { tab: num(live.n), strip, past } })
  const title = txt(reviewOf(last.kind, obj(last.data)).title).trim() || TITLES[last.kind]
  return wrapDoc(title, `\n<div class="bar has-tabs">${strip}</div>\n${past}\n`, `<script>\n"use strict";\n(${clientTabs.toString()})();\n</script>`, standalone)
}

// ── the summary a stop starts with ──────────────────────────────────────────
// A stop starts in the session, not on a page: a short text that says what the document does, what in it
// needs a decision, and whether a detailed review is recommended. The reader then proceeds or asks for the
// page. The text is built here, from the same data as the page, so that it cannot grow past its limit and
// cannot leave out what a review would have shown first.
export const SUMMARY_WORDS = 300
const wordsOf = (s) => txt(s).split(/\s+/).filter(Boolean)
const clip = (s, max) => {
  const w = wordsOf(s)
  return w.length <= max ? w.join(' ') : `${w.slice(0, max).join(' ')}…`
}
// A clipped part of a line still ends as a sentence, so the next part does not run into it.
const sentence = (s, max) => {
  const t = clip(s, max)
  return !t || /[.!?…]$/.test(t) ? t : `${t}.`
}
const PROCEED = { design: 'write the plan on this design', plan: 'build as the plan says', changes: 'continue with the run' }

export function summaryOf(kind, data, batch = null) {
  if (!KINDS.includes(kind)) throw new Error(`unknown kind: ${kind}`)
  const d = obj(data)
  const lines = []                         // {text, keep}: a line that is not kept is dropped first when the text is too long
  const say = (text, keep = true) => { if (txt(text).trim()) lines.push({ text: txt(text).trim(), keep }) }
  const reasons = []
  const answers = ['review', 'proceed']
  const review = reviewOf(kind, d)
  const decisions = decisionsOf(kind, d)

  if (kind === 'design') {
    const design = obj(d.design)
    say(`**${clip(txt(review.title).trim() || TITLES.design, 16)}** — design contract`)
    say(clip(txt(review.outcome).trim() || txt(design.summary), 50))
    const sections = arr(design.sections).map(obj)
    const byKind = new Map()
    for (const s of sections) byKind.set(kindHeading(s.kind), (byKind.get(kindHeading(s.kind)) || 0) + 1)
    if (sections.length) say(`Changes: ${many(sections.length, 'surface')} (${[...byKind].map(([k, n]) => `${k} ${n}`).join(', ')}).`)
    const q = obj(design.quality)
    const off = ['performance', 'scale', 'security'].map((k) => [k, strs(q[k]).length]).filter(([, n]) => n)
    if (off.length) say(`Departs from the default quality rules: ${off.map(([k, n]) => `${k} ${n}`).join(', ')}.`)
  }

  if (kind === 'plan') {
    const plan = obj(d.plan)
    const gate = obj(d.gate)
    say(`**${clip(txt(review.title).trim() || TITLES.plan, 16)}** — plan`)
    say(clip(txt(review.outcome).trim() || txt(plan.summary), 50))
    const batches = arr(plan.batches).length
    say(`Build: ${many(arr(plan.steps).length, 'step')}${batches > 1 ? ` in ${batches} batches. If you proceed, you approve this split and one commit for each verified batch on this branch.` : ' in one pass.'}`)
    const { state, diffs } = contractState(d)
    if (state !== 'none') {
      if (state === 'unchecked') {
        say('The check of the plan against the design you agreed did not run.')
        reasons.push('the plan was not checked against the design')
      } else if (state === 'agrees') {
        say(`The plan agrees with the design you agreed${arr(obj(obj(d.design).review).responses).length ? ', including the changes from your comments' : ''}.`)
      } else {
        say(`${many(diffs.length, 'difference')} from the design you agreed:`)
        diffs.slice(0, 3).forEach((x) => say(`- ${sentence(txt(x.item) || 'One part', 12)} Design: ${sentence(x.contract, 16)} Plan: ${sentence(x.plan, 16)} Effect: ${sentence(x.soWhat, 18)}`))
        if (diffs.length > 3) say(`- and ${diffs.length - 3} more on the page`)
        reasons.push(`${many(diffs.length, 'difference')} from the design`)
        answers.push('keep the design')
      }
    }
    const claims = arr(gate.claimChecks).map(obj)
    const doubtful = claims.filter((c) => ['refuted', 'unverifiable'].includes(txt(c.verdict)))
    if (doubtful.length) {
      say(`Claims about the code: ${claims.length - doubtful.length} verified, ${doubtful.length} not confirmed.`)
      doubtful.slice(0, 2).forEach((c) => say(`- ${txt(c.verdict)}: ${clip(c.claim, 20)}`, false))
      reasons.push(`${many(doubtful.length, 'claim')} about the code not confirmed`)
    }
    const missing = arr(obj(gate.liveCheck).needs).map(obj).filter((n) => txt(n.status) === 'missing')
    if (missing.length) {
      say(`Live check: ${many(missing.length, 'need')} missing. The criteria that depend on it will come back not proven.`)
      reasons.push('the live check cannot prove every criterion')
    }
    const unproven = arr(gate.criteriaIssues).map(obj)
    if (unproven.length) {
      say(`${many(unproven.length, 'success criterion', 'success criteria')} cannot be proven in this checkout:`)
      unproven.slice(0, 2).forEach((x) => say(`- ${sentence(strs(x.criteria).join(', ') || 'A criterion', 12)} ${sentence(x.problem, 18)}`, false))
      reasons.push(`${many(unproven.length, 'criterion', 'criteria')} cannot be proven here`)
    }
    if (obj(gate.planSize).over === true) {
      say('The plan is larger than agents read reliably. A narrower brief or more batches is safer.')
      reasons.push('the plan is too large')
    }
    const silent = strs(gate.agentFailures)
    if (silent.length) {
      say(`No answer from: ${clip(silent.join(', '), 12)}. Silence is not a pass.`)
      if (!reasons.length) reasons.push('a check gave no answer')
    }
  }

  if (kind === 'changes') {
    const c = obj(d.changes)
    const [outcomeText] = OUTCOMES[txt(c.outcome)] || ['Outcome not recorded']
    const where = batchLine(c, batch)
    say(`**${clip(txt(obj(obj(d.plan).review).title).trim() || TITLES.changes, 16)}** — change review${where ? `, ${clip(where, 14)}` : ''}`)
    say(`Outcome: ${outcomeText}.`)
    const results = arr(c.results).map(obj)
    const failed = results.filter((r) => r.passed === false)
    const changes = arr(c.changes).map(obj)
    const deviating = changes.filter((ch) => txt(ch.deviation).trim())
    const findings = arr(c.unresolvedBlocking).map(obj)
    const env = arr(c.environmentIssues).length
    const tests = arr(c.tests).map(obj)
    const low = tests.filter((t) => txt(t.value) === 'low').length
    say(`Checks: ${results.filter((r) => r.passed === true).length} passed, ${failed.length} failed. ${many(changes.length, 'change')}${deviating.length ? `, ${deviating.length} not as planned` : ''}. ${many(tests.length, 'test')}${low ? `, ${low} of low value` : ''}.`)
    const sha = txt(obj(c.commit).sha).slice(0, 12)
    if (sha) say(`Commit ${sha}.`, false)
    failed.slice(0, 3).forEach((r) => say(`- Failed: ${clip(r.name, 16)}`))
    findings.slice(0, 3).forEach((f) => say(`- Finding not resolved: ${clip(f.summary, 18)}`))
    deviating.slice(0, 3).forEach((ch) => say(`- Departs from the plan: ${clip(ch.deviation, 18)}`, false))
    if (env) say(`${many(env, 'environment issue')}.`)
    if (txt(c.outcome) !== 'passed') reasons.push(`the outcome is "${outcomeText}"`)
    if (failed.length) reasons.push(`${many(failed.length, 'check')} failed`)
    if (findings.length) reasons.push(`${many(findings.length, 'finding')} not resolved`)
    if (deviating.length) reasons.push(`${many(deviating.length, 'change departs', 'changes depart')} from the plan`)
  }

  // What the last review asked for, and what became of it.
  const answered = arr(review.responses).map(obj).filter((r) => txt(r.to).trim() || txt(r.changed).trim())
  if (answered.length) {
    const short = answered.filter((r) => ['declined', 'partly'].includes(txt(r.disposition)))
    say(`Since your last review: ${many(answered.length, 'point')} answered, ${short.length ? `${short.length} not applied in full` : 'all applied'}.`)
    short.slice(0, 2).forEach((r) => say(`- Not applied in full: ${clip(r.to, 18)}`))
    if (short.length) reasons.push(`${many(short.length, 'comment')} not applied in full`)
  }

  // A difference from the design is a decision too; it is named above, with both sides.
  const need = decisions.filter((q) => q.needed && !q.id.startsWith('difference:'))
  const quiet = decisions.filter((q) => !q.needed && q.type !== 'decided')
  if (need.length) {
    say(`Needs a decision (${need.length}):`)
    need.slice(0, 3).forEach((q) => say(`- ${DECISION_KINDS[q.type][0]}: ${clip(q.question, 24)}`))
    if (need.length > 3) say(`- and ${need.length - 3} more on the page`)
    reasons.push(`${many(need.length, 'decision needs', 'decisions need')} an answer`)
  }
  if (quiet.length) say(`${many(quiet.length, 'proposed decision or assumption stands', 'proposed decisions and assumptions stand')} as written if you proceed.`, false)

  const recommend = reasons.length ? 'review' : 'proceed'
  say(`Recommended: ${recommend}${reasons.length ? ` — ${reasons.slice(0, 4).map((r) => clip(r, 12)).join('; ')}${reasons.length > 4 ? `; and ${reasons.length - 4} more` : ''}.` : ' — nothing here needs a decision.'}`)
  say('- review: open the page and wait for your Send')
  say(`- proceed: ${PROCEED[kind]}${need.length ? ', on the recommended choice for each open decision' : ''}`)
  if (answers.includes('keep the design')) say('- keep the design: correct the plan to match the design, then build')

  // The limit holds whatever the document says: the lines that can go are dropped from the end, then the
  // longest line is cut.
  const count = () => lines.reduce((n, l) => n + wordsOf(l.text).length, 0)
  for (let i = lines.length - 1; i >= 0 && count() > SUMMARY_WORDS; i--) if (!lines[i].keep) lines.splice(i, 1)
  while (count() > SUMMARY_WORDS) {
    const k = lines.reduce((best, l, i) => (wordsOf(l.text).length > wordsOf(lines[best].text).length ? i : best), 0)
    const cut = Math.max(8, wordsOf(lines[k].text).length - (count() - SUMMARY_WORDS) - 1)
    if (cut >= wordsOf(lines[k].text).length) break
    lines[k].text = clip(lines[k].text, cut)
  }
  const text = lines.map((l) => l.text).join('\n')
  return { kind, text, words: wordsOf(text).length, recommend, reasons, answers }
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
    else if (a === '--summary') o.summary = true
    else if (a === '--doc') o.doc = true
    else if (a === '--not-reviewed') o.notReviewed = true
    else if (a === '--doc-dir') o.docDir = val()
    else if (a === '--doc-url') o.docUrl = val()
    else if (a === '--answer') o.answer = val()
    else throw new Error(`unknown argument ${a}`)
  }
  if (!o.runDir) throw new Error('--run-dir is required')
  // Recording the address of the document, or an answer from it, needs no kind: both are about the document.
  const aboutDoc = o.docUrl !== undefined || o.answer !== undefined
  if (!aboutDoc && !KINDS.includes(o.kind)) throw new Error('--kind must be design, plan or changes')
  if (o.notReviewed && !o.doc) throw new Error('--not-reviewed goes with --doc')
  if (o.docUrl !== undefined && !/^https:\/\/[^\s"'<>]+$/.test(o.docUrl)) throw new Error('--doc-url must be an https address')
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

// The review document sits beside the run folders of its worktree, so every run in the worktree adds to it.
const docDirOf = (o) => o.docDir || path.join(path.dirname(path.resolve(o.runDir)), 'review')
const readIndex = (dir) => {
  const index = obj(readJson(path.join(dir, 'tabs.json')))
  return { url: txt(index.url), tabs: arr(index.tabs).map(obj).filter((t) => KINDS.includes(t.kind) && num(t.n) !== null) }
}
const writeIndex = (dir, index) => fs.writeFileSync(path.join(dir, 'tabs.json'), `${JSON.stringify(index, null, 2)}\n`)
const answerFileOf = (dir, n) => path.join(dir, `tab-${n}.answer.json`)
// An answer counts only for the tab it names. An answer for another tab is an old answer.
const answerOf = (dir, n) => {
  const a = readJson(answerFileOf(dir, n))
  return a && typeof a === 'object' && num(a.tab) === n ? a : null
}
const waits = (dir, t) => Boolean(t) && t.reviewed !== false && t.closed !== true && !answerOf(dir, t.n)
const waitingTab = (dir, tabs) => tabs.slice().reverse().find((t) => waits(dir, t)) || null

// Adds the document as a tab, or finds the tab it already has, and writes the whole review document.
function addToDoc(o, data, mainKey) {
  const dir = docDirOf(o)
  fs.mkdirSync(dir, { recursive: true })
  const index = readIndex(dir)
  const runDir = path.resolve(o.runDir)
  const batch = o.batch ?? null
  // The plan is reviewed together with the checks made on it, so a new check result is a new version.
  const rev = revOf([data[mainKey], o.kind === 'plan' ? data.gate ?? null : null])
  // The newest tab of the same stage: the same kind and batch of the same run.
  const prev = index.tabs.slice().reverse().find((t) => t.kind === o.kind && (num(t.batch) ?? null) === batch && txt(t.runDir) === runDir)
  let tab = prev
  if (prev && txt(prev.rev) === rev) {
    // The same version again: the reader asked for the page after they went past it, or went past a page
    // that was open. No new tab; the state of the tab changes. An answer the page sent stays the record.
    if (answerOf(dir, prev.n)) { /* answered: nothing to change */ } else if (o.notReviewed) { if (prev.reviewed !== false) prev.closed = true } else { prev.reviewed = true; delete prev.closed }
  } else {
    // A new version takes the place of the one before it, so that one cannot be answered any more.
    if (waits(dir, prev)) prev.closed = true
    tab = { n: index.tabs.reduce((m, t) => Math.max(m, t.n), 0) + 1, kind: o.kind, batch, run: path.basename(runDir), runDir, rev, at: new Date().toISOString(), reviewed: !o.notReviewed }
    index.tabs.push(tab)
    fs.writeFileSync(path.join(dir, `tab-${tab.n}.json`), `${JSON.stringify(data)}\n`)
  }
  // One tab at most waits. A tab of another stage that the reader went past leaves an open review as it
  // is; a page opened for review closes any other page that was open, and the caller is told which.
  const closed = []
  if (waits(dir, tab)) for (const t of index.tabs) if (t !== tab && waits(dir, t)) { t.closed = true; closed.push(t.n) }
  writeIndex(dir, index)
  const tabs = index.tabs.map((t) => ({ ...t, data: readJson(path.join(dir, `tab-${t.n}.json`)), answer: answerOf(dir, t.n) })).filter((t) => t.data && typeof t.data === 'object')
  const out = o.out || path.join(dir, 'review.html')
  fs.writeFileSync(out, renderDoc({ tabs, standalone: o.standalone }))
  const open = waitingTab(dir, index.tabs)
  return { out, kind: o.kind, items: itemsFor(o.kind, data).length, tab: tab.n, tabs: tabs.length, waits: waits(dir, tab), waitingTab: open ? open.n : null, closed, url: index.url, answerFile: answerFileOf(dir, tab.n) }
}

// Takes the answer the page sent and keeps it with its tab. This is the one gate an answer goes through, so
// an answer for an earlier tab cannot be read as the answer to the tab that waits now.
function takeAnswer(o) {
  const dir = docDirOf(o)
  const index = readIndex(dir)
  const last = waitingTab(dir, index.tabs)
  const a = readJson(o.answer)
  if (!a || typeof a !== 'object' || Array.isArray(a)) throw new Error(`${o.answer} is missing or not a JSON object`)
  if (!last) throw new Error('no tab of the review document waits for an answer')
  if (num(a.tab) !== last.n) throw new Error(`this answer is for tab ${num(a.tab) ?? '(none)'}; the tab that waits is ${last.n}. It is an old answer: do not act on it`)
  fs.writeFileSync(answerFileOf(dir, last.n), `${JSON.stringify(a, null, 2)}\n`)
  const comments = arr(a.comments).length
  const decisions = arr(a.decisions).map(obj).filter((x) => ['saved', 'deferred'].includes(txt(x.state))).length
  const excluded = strs(a.excludedTests).length
  const line = `I have your review: ${many(comments, 'comment')}, ${many(decisions, 'decision')}${excluded ? `, ${many(excluded, 'test')} excluded` : ''}${a.goAhead === true ? ' — go-ahead' : ''}.`
  return { accepted: true, tab: last.n, kind: last.kind, batch: num(last.batch), goAhead: a.goAhead === true, comments, decisions, excludedTests: excluded, line, answerFile: answerFileOf(dir, last.n) }
}

function main(argv) {
  let o
  try { o = parseArgs(argv) } catch (e) {
    process.stderr.write(`review-page: ${e.message}\n${USAGE}\n`)
    return 2
  }
  const print = (v) => process.stdout.write(`${JSON.stringify(v)}\n`)
  if (o.docUrl !== undefined || o.answer !== undefined) {
    try {
      if (o.answer !== undefined) { print(takeAnswer(o)); return 0 }
      const dir = docDirOf(o)
      fs.mkdirSync(dir, { recursive: true })
      const index = readIndex(dir)
      index.url = o.docUrl
      writeIndex(dir, index)
      print({ url: index.url, tabs: index.tabs.length })
      return 0
    } catch (e) {
      process.stderr.write(`review-page: ${e.message}\n`)
      return 2
    }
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
  if (o.summary) { print(summaryOf(o.kind, data, o.batch ?? null)); return 0 }
  if (o.doc) { print(addToDoc(o, data, mainKey)); return 0 }
  const out = o.out || path.join(o.runDir, o.batch ? `review-${o.kind}-b${o.batch}.html` : `review-${o.kind}.html`)
  const html = renderPage({ kind: o.kind, runDir: path.resolve(o.runDir), batch: o.batch ?? null, data, standalone: o.standalone, title: o.title })
  fs.writeFileSync(out, html)
  print({ out, kind: o.kind, items: itemsFor(o.kind, data).length })
  return 0
}

const invoked = (() => {
  try { return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)) } catch { return false }
})()
if (invoked) process.exit(main(process.argv.slice(2)))
