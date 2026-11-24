// The decision review page for `decisions.mjs page`: one consequential question at a time, with an
// overview, progress, and one action that sends the answers back to the session. Escaping, theme,
// diagrams and sending are the shared shell in page.mjs; every value in plan.json is untrusted.

import { revOf } from './harness.mjs'
import { arr, txt, esc, tag, field, list, diagramHtml, pageHtml, sendBar } from './page.mjs'

const CLASS_ORDER = ['required', 'recommended', 'delegated', 'inherited', 'informational']
const CLASS_WORDS = { required: 'Needs your decision', recommended: 'Recommended', inherited: 'Settled by a pattern', delegated: 'Engineer decides', informational: 'For information' }
const STATE_WORDS = { proposed: 'Not answered', reviewing: 'Sent back', approved: 'Approved', rejected: 'Rejected', delegated: 'Delegated', deferred: 'Deferred', stale: 'Changed — look again', superseded: 'Removed' }
const ACTION_WORDS = [
  ['approve', 'Approve the recommendation'], ['select', 'Choose another option'], ['constrain', 'Approve with constraints'],
  ['custom', 'Propose another option'], ['clarify', 'Ask a question'], ['redesign', 'Ask for a redesign'],
  ['delegate', 'Leave it to the engineer'], ['defer', 'Decide later'], ['reject', 'Reject the recommendation'],
]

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

// ── One decision ────────────────────────────────────────────────────────────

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
  const body = `<header><h1>Engineering decisions</h1><p class="lede">${esc(plan && plan.summary)}</p>
<p class="muted">${ds.length} decision${ds.length === 1 ? '' : 's'} from a plan of ${arr(plan && plan.steps).length} step${arr(plan && plan.steps).length === 1 ? '' : 's'}. The full plan is <code>plan.json</code> beside this page.</p>
<ul class="counts">${counts.map(([w, v, tone]) => `<li class="${tone}"><b>${v}</b> ${esc(w)}</li>`).join('')}</ul>
${problems ? `<div class="warnbox"><h2>Contradictions</h2><ul>${problems}</ul></div>` : ''}
<div class="mode"><button type="button" class="btn primary" id="guided">One at a time</button><button type="button" class="btn" id="all">Show all</button></div></header>
<nav class="overview" aria-label="Decisions"><h2>Overview</h2><ol>${overview || '<li>No decisions: the plan needs none.</li>'}</ol></nav>
<section class="cards">${ds.map((d, i) => card(d, entry.get(d.id), i, ds.length)).join('')}</section>
<div class="guide" hidden><button type="button" class="btn" id="back">Back</button><span id="where" class="muted"></span><button type="button" class="btn primary" id="next">Next</button></div>
${sendBar('<span id="answered" class="muted"></span>', '<button type="button" class="btn" id="draft">Send as draft</button><button type="button" class="btn primary" id="final">Send decisions</button><button type="button" class="btn" id="copy">Copy answers</button>')}`
  return pageHtml({ title: 'Decision Review', css: CSS, body, data, client: CLIENT }, { standalone })
}

const CSS = `
.opt { border: 1px solid var(--line); border-radius: 8px; padding: 8px 10px; margin-top: 6px; } .opt summary { cursor: pointer; }
.act { display: grid; gap: 8px; border-top: 1px solid var(--line); padding-top: 12px; }
.pick { display: flex; flex-wrap: wrap; gap: 12px; } .mode, .guide { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
`

// Runs in the page. Text is written with textContent; nothing from the data reaches innerHTML.
const CLIENT = `(function () {
  var data = JSON.parse(document.getElementById('data').textContent)
  var cards = Array.prototype.slice.call(document.querySelectorAll('.card'))
  var at = 0, guided = false
  var answers = {}
  try { answers = JSON.parse(localStorage.getItem(data.key) || '{}') || {} } catch (e) { answers = {} }
  function save() { try { localStorage.setItem(data.key, JSON.stringify(answers)) } catch (e) {} }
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
    return { schema: 'answers/1', final: final, minutes: review.minutes(), answers: list }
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
  document.getElementById('draft').addEventListener('click', function () { review.send(payload(false), false) })
  document.getElementById('final').addEventListener('click', function () { review.send(payload(true), true) })
  document.getElementById('copy').addEventListener('click', function () { review.copy(payload(true)) })
  count()
  mode(cards.length > 1)
})()`
