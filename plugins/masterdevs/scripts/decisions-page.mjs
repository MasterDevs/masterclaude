// The decision review page for `decisions.mjs page`: one consequential question at a time, with an
// overview, progress, and one action that sends the answers back to the session.
//
// Every value in plan.json is untrusted: an agent wrote it, and it can quote code or user text. Text is
// HTML-escaped here, the embedded data block escapes "<", and the page script writes text with
// textContent only. Diagrams are Mermaid source in `<pre class="mermaid">`: a Claude artifact draws them
// itself; a standalone page (Codex, a local file) loads Mermaid from a pinned CDN build, and without a
// network shows the source and the parts list, which name the same things.

import { revOf } from './harness.mjs'

const arr = (v) => (Array.isArray(v) ? v : [])
const txt = (v) => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '')
const esc = (v) => txt(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
const jsonForScript = (v) => JSON.stringify(v).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026')
  .replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')

const CLASS_ORDER = ['required', 'recommended', 'delegated', 'inherited', 'informational']
const CLASS_WORDS = { required: 'Needs your decision', recommended: 'Recommended', inherited: 'Settled by a pattern', delegated: 'Engineer decides', informational: 'For information' }
const STATE_WORDS = { proposed: 'Not answered', reviewing: 'Sent back', approved: 'Approved', rejected: 'Rejected', delegated: 'Delegated', deferred: 'Deferred', stale: 'Changed — look again', superseded: 'Removed' }
const ACTION_WORDS = [
  ['approve', 'Approve the recommendation'], ['select', 'Choose another option'], ['constrain', 'Approve with constraints'],
  ['custom', 'Propose another option'], ['clarify', 'Ask a question'], ['redesign', 'Ask for a redesign'],
  ['delegate', 'Leave it to the engineer'], ['defer', 'Decide later'], ['reject', 'Reject the recommendation'],
]
const MERMAID = 'https://cdn.jsdelivr.net/npm/mermaid@10.9.1/dist/mermaid.min.js'

// Foundations first: a decision comes after every decision it depends on; then by class, then plan order.
export function ordered(ds) {
  const byId = new Map(ds.map((d) => [d.id, d]))
  const rank = (d) => CLASS_ORDER.indexOf(d.class)
  const out = [], done = new Set(), busy = new Set()
  const visit = (d) => {
    if (done.has(d.id) || busy.has(d.id)) return
    busy.add(d.id)
    arr(d.dependsOn).map((id) => byId.get(id)).filter(Boolean).sort((a, b) => rank(a) - rank(b)).forEach(visit)
    busy.delete(d.id)
    done.add(d.id)
    out.push(d)
  }
  ;[...ds].sort((a, b) => rank(a) - rank(b) || ds.indexOf(a) - ds.indexOf(b)).forEach(visit)
  return out
}

// ── Diagrams ────────────────────────────────────────────────────────────────

const label = (s) => txt(s).replace(/["\n\r;#]/g, ' ').trim() || '?'
export function mermaidOf(g) {
  const nodes = arr(g && g.nodes).filter((n) => n && txt(n.id))
  const id = (s) => `n${revOf(s)}`
  const named = (n) => `${label(n.label || n.id)}${n.inferred ? ' (inferred)' : ''}`
  const edges = arr(g && g.edges).filter((e) => e && txt(e.from) && txt(e.to))
  const kind = txt(g && g.kind)
  if (kind === 'sequence') {
    return ['sequenceDiagram', ...nodes.map((n) => `  participant ${id(n.id)} as ${named(n)}`),
      ...edges.map((e) => `  ${id(e.from)}->>${id(e.to)}: ${label(e.label) === '?' ? ' ' : label(e.label)}`)].join('\n')
  }
  if (kind === 'state') {
    return ['stateDiagram-v2', ...nodes.map((n) => `  state "${named(n)}" as ${id(n.id)}`),
      ...edges.map((e) => `  ${id(e.from)} --> ${id(e.to)}${txt(e.label) ? ` : ${label(e.label)}` : ''}`)].join('\n')
  }
  if (kind === 'entity') {
    const ent = (s) => { const n = nodes.find((x) => x.id === s); return `${label(n ? n.label || s : s)}${n && n.inferred ? ' inferred' : ''}`.replace(/\W+/g, '_') }
    return ['erDiagram', ...nodes.map((n) => `  ${ent(n.id)} {\n    string ${txt(n.ref) ? 'ref' : 'id'}\n  }`),
      ...edges.map((e) => `  ${ent(e.from)} ||--o{ ${ent(e.to)} : "${label(e.label) === '?' ? 'has' : label(e.label)}"`)].join('\n')
  }
  const lines = ['flowchart LR', ...nodes.map((n) => `  ${id(n.id)}["${named(n)}"]`),
    ...edges.map((e) => `  ${id(e.from)} -->${txt(e.label) ? `|"${label(e.label)}"|` : ''} ${id(e.to)}`),
    '  classDef new stroke:#2e8b57,stroke-width:3px', '  classDef changed stroke:#c77700,stroke-width:3px',
    '  classDef removed stroke:#c0392b,stroke-dasharray:4 3', '  classDef inferred stroke-dasharray:6 4']
  for (const n of nodes) {
    const c = ['new', 'changed', 'removed'].includes(n.change) ? n.change : n.inferred ? 'inferred' : ''
    if (c) lines.push(`  class ${id(n.id)} ${c}`)
  }
  return lines.join('\n')
}

function diagramHtml(g) {
  const parts = arr(g.nodes).map((n) => `<li><b>${esc(n.label || n.id)}</b>${n.change && n.change !== 'same' ? ` <span class="tag">${esc(n.change)}</span>` : ''}${n.inferred ? ' <span class="tag">inferred</span>' : ''}${n.ref ? ` — <code>${esc(n.ref)}</code>` : ''}</li>`).join('')
  const shows = txt(g.shows) === 'current' ? 'Today' : txt(g.shows) ? `Option ${esc(g.shows)}` : ''
  return `<figure class="dg"><figcaption>${shows ? `<span class="tag">${shows}</span> ` : ''}${esc(g.title)}</figcaption>` +
    `<pre class="mermaid">${esc(mermaidOf(g))}</pre>` +
    `<details><summary>Parts and where they are in the code</summary><ul>${parts}</ul></details></figure>`
}

// ── One decision ────────────────────────────────────────────────────────────

const field = (name, value) => (txt(value).trim() ? `<div class="f"><h3>${esc(name)}</h3><p>${esc(value)}</p></div>` : '')
const list = (name, values) => (arr(values).length ? `<div class="f"><h3>${esc(name)}</h3><ul>${arr(values).map((v) => `<li>${esc(v)}</li>`).join('')}</ul></div>` : '')
const tag = (word, tone = '') => `<span class="tag${tone ? ` ${tone}` : ''}">${esc(word)}</span>`
const stateTone = (s) => (s === 'approved' || s === 'delegated' ? 'ok' : s === 'stale' || s === 'rejected' ? 'bad' : s === 'reviewing' || s === 'deferred' ? 'warn' : '')

function optionHtml(d, o) {
  const rows = [['Changes', arr(o.components).join(', ')], ['Benefits', o.benefits], ['Disadvantages', o.drawbacks],
    ['How it fails', o.failureModes], ['Running and maintaining it', o.operations], ['Compatibility', o.compatibility],
    ['Effort', o.complexity]].filter(([, v]) => txt(v).trim())
  return `<details class="opt"${o.id === d.recommended ? ' open' : ''}><summary><b>${esc(o.id)}</b> ${esc(o.summary)}` +
    `${o.id === d.recommended ? ` ${tag('Recommended', 'ok')}` : ''}</summary>` +
    `<dl>${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl></details>`
}

function card(d, e, i, total) {
  const state = (e && e.state) || 'proposed'
  const asks = !['inherited', 'informational'].includes(d.class)
  const actions = asks
    ? `<div class="act" data-i="${i}"><label class="lbl">Your answer <select class="action" name="action${i}"><option value="">Choose…</option>` +
      ACTION_WORDS.map(([v, w]) => `<option value="${v}">${esc(w)}</option>`).join('') + `</select></label>` +
      `<div class="pick" hidden>${arr(d.options).map((o) => `<label><input type="radio" name="o${i}" value="${esc(o.id)}"> ${esc(o.id)}</label>`).join(' ')}</div>` +
      `<label class="lbl txt" hidden><span class="txtlabel">Details</span><textarea class="text" name="text${i}" rows="3"></textarea></label>` +
      `<label class="lbl">Comment (not an approval) <textarea class="comment" name="comment${i}" rows="2"></textarea></label></div>`
    : `<p class="muted">${d.class === 'inherited' ? `Settled by the approved pattern ${esc(d.pattern)}. Nothing to answer unless you disagree; say so in a comment.` : 'Nothing to answer.'}</p>` +
      `<div class="act" data-i="${i}"><label class="lbl">Comment (not an approval) <textarea class="comment" name="comment${i}" rows="2"></textarea></label></div>`
  const support = [list('Evidence', d.evidence), list('Constraints', d.constraints),
    list('Depends on', d.dependsOn), field('How it is verified', d.verify),
    arr(d.clarifications).length ? `<div class="f"><h3>Questions answered</h3>${arr(d.clarifications).map((c) => `<p><b>${esc(c && c.question)}</b><br>${esc(c && c.answer)}</p>`).join('')}</div>` : '',
    e && arr(e.history).length ? list('History', arr(e.history).map((h) => [h.at, h.state || h.action, h.by, h.why || h.text || h.comment].filter(Boolean).join(' · '))) : '',
  ].join('')
  return `<article class="card" id="d-${esc(d.id)}" data-i="${i}">` +
    `<p class="pos muted">Decision ${i + 1} of ${total} · ${esc(d.id)}</p>` +
    `<h2>${esc(d.question)}</h2><p class="tags">${tag(CLASS_WORDS[d.class] || d.class, d.class === 'required' ? 'warn' : '')} ${tag(STATE_WORDS[state] || state, stateTone(state))}</p>` +
    field('Context', d.problem) + field('Why it matters', d.why) + field('What the code does today', d.existing) +
    arr(d.diagrams).map(diagramHtml).join('') +
    (txt(d.example).trim() ? `<div class="f"><h3>For example</h3><pre class="ex">${esc(d.example)}</pre></div>` : '') +
    `<div class="f"><h3>Options</h3>${arr(d.options).map((o) => optionHtml(d, o)).join('')}</div>` +
    field('Recommendation', d.recommended ? `${d.recommended}${optionOf(d) ? ` — ${optionOf(d)}` : ''}` : '') +
    field('What is still uncertain', d.uncertainty) + actions +
    (support ? `<details class="more"><summary>Evidence and history</summary>${support}</details>` : '') + `</article>`
}
const optionOf = (d) => { const o = arr(d.options).find((x) => x && x.id === d.recommended); return o ? o.summary : '' }

// ── The page ────────────────────────────────────────────────────────────────

// `decisions` are the plan's, each with its `rev`; `st` is `status()` from decisions.mjs.
export function renderPage(plan, decisions, state, st, { standalone = false } = {}) {
  const ds = ordered(decisions)
  const entry = new Map(arr(state && state.decisions).map((e) => [e.id, e]))
  const n = (s) => st.states[s] || 0
  const counts = [['Blocking', st.blocking.length, st.blocking.length ? 'warn' : 'ok'], ['Approved', n('approved'), ''],
    ['Unresolved', n('proposed') + n('reviewing') + n('deferred'), ''], ['Changed', n('stale'), n('stale') ? 'bad' : ''],
    ['From a pattern', ds.filter((d) => d.class === 'inherited').length, ''], ['Delegated', n('delegated'), '']]
  const overview = ds.map((d, i) => `<li><a href="#d-${esc(d.id)}" data-i="${i}">${esc(d.id)} · ${esc(d.question)}</a> ` +
    `${tag(CLASS_WORDS[d.class] || d.class)} ${tag(STATE_WORDS[(entry.get(d.id) || {}).state || 'proposed'], stateTone((entry.get(d.id) || {}).state))}</li>`).join('')
  const problems = st.contradictions.map((c) => `<li>${esc(c.why)}</li>`).join('')
  const data = { decisions: ds.map((d) => ({ id: d.id, rev: d.rev, recommended: d.recommended, asks: !['inherited', 'informational'].includes(d.class) })),
    key: `masterdevs-decisions:${revOf(ds.map((d) => d.rev))}` }
  const body = `<title>Decision Review</title>
<meta name="claude:viewport-fit-sides" content="cover">
<style>${CSS}</style>
<main class="page">
<header><h1>Engineering decisions</h1><p class="lede">${esc(plan && plan.summary)}</p>
<p class="muted">${ds.length} decision${ds.length === 1 ? '' : 's'} from a plan of ${arr(plan && plan.steps).length} step${arr(plan && plan.steps).length === 1 ? '' : 's'}. The full plan is <code>plan.json</code> beside this page.</p>
<ul class="counts">${counts.map(([w, v, tone]) => `<li class="${tone}"><b>${v}</b> ${esc(w)}</li>`).join('')}</ul>
${problems ? `<div class="warnbox"><h2>Contradictions</h2><ul>${problems}</ul></div>` : ''}
<div class="mode"><button type="button" class="btn primary" id="guided">One at a time</button><button type="button" class="btn" id="all">Show all</button></div></header>
<nav class="overview" aria-label="Decisions"><h2>Overview</h2><ol>${overview || '<li>No decisions: the plan needs none.</li>'}</ol></nav>
<section class="cards">${ds.map((d, i) => card(d, entry.get(d.id), i, ds.length)).join('')}</section>
<div class="guide" hidden><button type="button" class="btn" id="back">Back</button><span id="where" class="muted"></span><button type="button" class="btn primary" id="next">Next</button></div>
<footer class="send"><span id="answered" class="muted"></span><span id="say" role="status"></span>
<button type="button" class="btn" id="draft">Send as draft</button><button type="button" class="btn primary" id="final">Send decisions</button><button type="button" class="btn" id="copy">Copy answers</button></footer>
<textarea id="copied" readonly hidden></textarea>
</main>
<script id="data" type="application/json">${jsonForScript(data)}</script>
<script>${CLIENT}</script>`
  if (!standalone) return body
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `</head><body>${body}<script src="${MERMAID}"></script><script>try { mermaid.initialize({ startOnLoad: true }) } catch (e) {}</script></body></html>`
}

const CSS = `
:root { --bg: #f7f6f1; --surface: #fffefa; --fg: #1d2523; --muted: #5b6561; --line: #d8dbd2;
  --accent: #17604f; --on-accent: #ffffff; --ok: #1d6b3a; --ok-soft: #dff1e5; --warn: #8a4b08; --warn-soft: #f6e8d2;
  --bad: #a3271f; --bad-soft: #f8e0dd; --code-bg: #eceae2; }
@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) { --bg: #131614; --surface: #1b1f1d; --fg: #e7e9e3;
  --muted: #9da8a2; --line: #2f3733; --accent: #7fcfb6; --on-accent: #0c1a16; --ok: #79d39a; --ok-soft: #173225;
  --warn: #e9b56a; --warn-soft: #3a2c14; --bad: #f08a80; --bad-soft: #3d1c19; --code-bg: #252b28; color-scheme: dark; } }
:root[data-theme="dark"] { --bg: #131614; --surface: #1b1f1d; --fg: #e7e9e3; --muted: #9da8a2; --line: #2f3733;
  --accent: #7fcfb6; --on-accent: #0c1a16; --ok: #79d39a; --ok-soft: #173225; --warn: #e9b56a; --warn-soft: #3a2c14;
  --bad: #f08a80; --bad-soft: #3d1c19; --code-bg: #252b28; color-scheme: dark; }
* { box-sizing: border-box; }
body { background: var(--bg); color: var(--fg); font: 15px/1.55 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
.page { max-width: 860px; margin: 0 auto; padding-block: 24px 96px; padding-left: max(16px, env(safe-area-inset-left, 0px)); padding-right: max(16px, env(safe-area-inset-right, 0px)); display: grid; gap: 20px; }
h1 { font-size: 1.6rem; margin: 0 0 4px; text-wrap: balance; } h2 { font-size: 1.2rem; margin: 0; text-wrap: balance; }
h3 { font-size: .78rem; letter-spacing: .06em; text-transform: uppercase; color: var(--muted); margin: 0 0 4px; }
p { margin: 0; } .muted { color: var(--muted); } .lede { font-size: 1.05rem; max-width: 68ch; }
code, pre { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: .85em; }
pre { background: var(--code-bg); padding: 10px; border-radius: 6px; overflow-x: auto; margin: 0; }
.counts { list-style: none; padding: 0; margin: 12px 0; display: flex; flex-wrap: wrap; gap: 8px; }
.counts li { background: var(--surface); border: 1px solid var(--line); border-radius: 6px; padding: 4px 10px; }
.counts li.warn { border-color: var(--warn); } .counts li.bad { border-color: var(--bad); } .counts li.ok { border-color: var(--ok); }
.warnbox { background: var(--bad-soft); border: 1px solid var(--bad); border-radius: 8px; padding: 12px; }
.overview, .card { background: var(--surface); border: 1px solid var(--line); border-radius: 10px; padding: 16px; min-width: 0; }
.overview ol { margin: 8px 0 0; padding-left: 1.4em; display: grid; gap: 6px; } .overview a { color: var(--fg); }
.cards { display: grid; gap: 20px; position: relative; } .card { display: grid; gap: 14px; }
.card.off { position: absolute; left: -99999px; top: 0; width: 100%; }
.tag { display: inline-block; font-size: .75rem; border: 1px solid var(--line); border-radius: 99px; padding: 1px 8px; }
.tag.ok { background: var(--ok-soft); border-color: var(--ok); } .tag.warn { background: var(--warn-soft); border-color: var(--warn); }
.tag.bad { background: var(--bad-soft); border-color: var(--bad); }
.f ul { margin: 0; padding-left: 1.2em; } .opt { border: 1px solid var(--line); border-radius: 8px; padding: 8px 10px; margin-top: 6px; }
.opt summary { cursor: pointer; } dl { display: grid; grid-template-columns: max-content 1fr; gap: 4px 12px; margin: 8px 0 0; }
dt { color: var(--muted); } dd { margin: 0; min-width: 0; } @media (max-width: 520px) { dl { grid-template-columns: 1fr; } }
.dg { margin: 0; display: grid; gap: 6px; overflow-x: auto; } .dg pre.mermaid { background: transparent; }
.act { display: grid; gap: 8px; border-top: 1px solid var(--line); padding-top: 12px; }
.lbl { display: grid; gap: 4px; font-weight: 600; } select, textarea { font: inherit; color: var(--fg); background: var(--bg); border: 1px solid var(--line); border-radius: 6px; padding: 6px; width: 100%; }
.pick { display: flex; flex-wrap: wrap; gap: 12px; } [hidden] { display: none !important; }
.btn { font: inherit; padding: 6px 14px; border-radius: 6px; border: 1px solid var(--line); background: var(--surface); color: var(--fg); cursor: pointer; }
.btn.primary { background: var(--accent); color: var(--on-accent); border-color: var(--accent); }
.mode, .guide { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.send { position: sticky; bottom: 0; display: flex; flex-wrap: wrap; gap: 8px; align-items: center; background: var(--surface); border: 1px solid var(--line); border-radius: 10px; padding: 10px 12px; }
#say { flex: 1 1 200px; } #say.ok { color: var(--ok); } #say.bad { color: var(--bad); }
#copied { width: 100%; min-height: 8rem; }
`

// Runs in the page. Text is written with textContent; nothing from the data reaches innerHTML.
const CLIENT = `(function () {
  var data = JSON.parse(document.getElementById('data').textContent)
  var cards = Array.prototype.slice.call(document.querySelectorAll('.card'))
  var started = Date.now(), at = 0, guided = false, db = null
  var answers = {}
  try { answers = JSON.parse(localStorage.getItem(data.key) || '{}') || {} } catch (e) { answers = {} }
  function save() { try { localStorage.setItem(data.key, JSON.stringify(answers)) } catch (e) {} }
  function say(t, tone) { var s = document.getElementById('say'); s.textContent = t; s.className = tone || '' }
  var NEEDS_TEXT = { constrain: 'The constraints', custom: 'The option you propose', clarify: 'Your question', redesign: 'What to change', reject: 'Why (optional)' }
  data.decisions.forEach(function (d, i) {
    var box = document.querySelector('.act[data-i="' + i + '"]')
    if (!box) return
    var a = answers[d.id] || (answers[d.id] = {})
    var sel = box.querySelector('.action'), pick = box.querySelector('.pick'), tl = box.querySelector('.txt')
    var text = box.querySelector('.text'), comment = box.querySelector('.comment')
    function show() {
      if (!sel) return
      pick.hidden = sel.value !== 'select'
      tl.hidden = !NEEDS_TEXT[sel.value]
      if (NEEDS_TEXT[sel.value]) tl.querySelector('.txtlabel').textContent = NEEDS_TEXT[sel.value]
    }
    if (sel) {
      sel.value = a.action || ''
      Array.prototype.forEach.call(pick.querySelectorAll('input'), function (r) { r.checked = r.value === a.option; r.addEventListener('change', function () { a.option = r.value; save(); count() }) })
      text.value = a.text || ''
      sel.addEventListener('change', function () { a.action = sel.value; save(); show(); count() })
      text.addEventListener('input', function () { a.text = text.value; save() })
    }
    comment.value = a.comment || ''
    comment.addEventListener('input', function () { a.comment = comment.value; save(); count() })
    show()
  })
  function payload(final) {
    var list = []
    data.decisions.forEach(function (d) {
      var a = answers[d.id] || {}
      var action = a.action || (a.comment && a.comment.trim() ? 'comment' : '')
      if (!action) return
      var one = { id: d.id, rev: d.rev, action: action }
      if (action === 'select' && a.option) one.option = a.option
      if (a.text && a.text.trim() && action !== 'comment') one.text = a.text.trim()
      if (a.comment && a.comment.trim()) one.comment = a.comment.trim()
      list.push(one)
    })
    return { schema: 'answers/1', final: final, minutes: Math.round((Date.now() - started) / 6000) / 10, answers: list }
  }
  function count() {
    var asks = data.decisions.filter(function (d) { return d.asks }).length
    var done = data.decisions.filter(function (d) { return d.asks && answers[d.id] && answers[d.id].action }).length
    document.getElementById('answered').textContent = done + ' of ' + asks + ' answered'
  }
  function go(i, scroll) {
    at = Math.max(0, Math.min(cards.length - 1, i))
    cards.forEach(function (c, k) { c.classList.toggle('off', guided && k !== at) })
    document.getElementById('where').textContent = cards.length ? (at + 1) + ' of ' + cards.length : ''
    if (scroll && guided && cards[at]) cards[at].scrollIntoView({ block: 'start' })
  }
  function mode(on) { guided = on; document.querySelector('.guide').hidden = !on; go(at) }
  document.getElementById('guided').addEventListener('click', function () { mode(true) })
  document.getElementById('all').addEventListener('click', function () { mode(false) })
  document.getElementById('back').addEventListener('click', function () { go(at - 1, true) })
  document.getElementById('next').addEventListener('click', function () { go(at + 1, true) })
  Array.prototype.forEach.call(document.querySelectorAll('.overview a[data-i]'), function (l) {
    l.addEventListener('click', function (ev) { if (guided) { ev.preventDefault(); go(Number(l.getAttribute('data-i')), true) } })
  })
  function send(final) {
    var p = payload(final)
    if (!db) { copy(p); return }
    say('Sending.')
    Promise.resolve(db.doc('responses/latest').set(p)).then(function () {
      say((final ? 'Sent. ' : 'Draft sent. ') + 'Tell the session "sent".', 'ok')
    }, function (e) { say('Not sent: ' + (e && e.message ? e.message : 'unknown error') + '. Use Copy answers.', 'bad') })
  }
  function copy(p) {
    var text = JSON.stringify(p, null, 2), box = document.getElementById('copied')
    function fallback() { box.hidden = false; box.value = text; box.select(); say('Copy is blocked here: select the text below and paste it into the session.', 'bad') }
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(function () { say('Copied. Paste it into the session.', 'ok') }, fallback)
      else fallback()
    } catch (e) { fallback() }
  }
  document.getElementById('draft').addEventListener('click', function () { send(false) })
  document.getElementById('final').addEventListener('click', function () { send(true) })
  document.getElementById('copy').addEventListener('click', function () { copy(payload(true)) })
  try {
    if (window.claude && typeof window.claude.use === 'function') {
      Promise.resolve(window.claude.use('db')).then(function (d) { db = d || null }, function () { db = null })
    }
  } catch (e) { db = null }
  count()
  mode(cards.length > 1)
})()`
