// The decision review page for `decisions.mjs page`: a checklist. It says first what the reviewer must do
// and whether anything blocks the build. Then each open question shows with its recommended answer and two
// buttons, Approve and Change, and keeps its reasons, options and diagrams folded under it. Settled
// decisions and the plan summary are folded away. One button sends the answers back to the session.
// Escaping, theme, diagrams and sending are the shared shell in page.mjs; every value in plan.json is untrusted.

import { revOf } from './harness.mjs'
import { arr, txt, esc, tag, field, list, inline, markdown, diagramHtml, pageHtml, sendBar } from './page.mjs'

const CLASS_ORDER = ['required', 'recommended', 'delegated', 'inherited', 'informational']
const STATE_WORDS = { reviewing: 'Sent back to the architect', approved: 'Approved earlier', rejected: 'Rejected', delegated: 'Left to the engineer',
  deferred: 'Deferred', stale: 'Changed since your answer — look again' }
const MORE_ACTIONS = [['constrain', 'Approve, with constraints'], ['custom', 'Propose another option'], ['redesign', 'Ask for a redesign'],
  ['delegate', 'Leave it to the engineer'], ['defer', 'Decide later'], ['reject', 'Reject the recommendation']]
const asks = (d) => !['inherited', 'informational'].includes(d.class)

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

// ── The answers ─────────────────────────────────────────────────────────────
//
// These three run in the page (their source is copied into it) and in the tests. `decisions` is the page
// data: { id, rev, asks, required, done }; `answers` maps an id to { action, option, text, comment }.

// The questions still waiting for a complete answer. A decision approved in an earlier round is not waiting.
export function openOf(decisions, answers) {
  var needsText = ['constrain', 'custom', 'clarify', 'redesign']
  return decisions.filter(function (d) {
    var a = answers[d.id] || {}
    if (!d.asks || d.done) return false
    if (!a.action) return true
    if (a.action === 'select') return !a.option
    return needsText.indexOf(a.action) >= 0 && !(a.text && a.text.trim())
  })
}

// "Approve all remaining": every open question takes its recommendation, except one a person must decide.
export function approveRest(decisions, answers) {
  var n = 0
  openOf(decisions, answers).forEach(function (d) {
    if (d.required) return
    var a = answers[d.id] || (answers[d.id] = {})
    a.action = 'approve'
    delete a.option
    n++
  })
  return n
}

// The answers/1 document `decisions.mjs answer` reads. An incomplete answer is sent as its comment, or not at all.
export function payloadOf(decisions, answers, final, minutes) {
  var list = [], open = openOf(decisions, answers).map(function (d) { return d.id })
  decisions.forEach(function (d) {
    var a = answers[d.id] || {}
    var comment = a.comment && a.comment.trim()
    var action = a.action && open.indexOf(d.id) < 0 ? a.action : comment ? 'comment' : ''
    if (!action) return
    var one = { id: d.id, rev: d.rev, action: action }
    if (action === 'select') one.option = a.option
    if (a.text && a.text.trim() && action !== 'comment' && action !== 'approve' && action !== 'select') one.text = a.text.trim()
    if (comment) one.comment = comment
    list.push(one)
  })
  return { schema: 'answers/1', final: final, minutes: minutes, answers: list }
}

// ── One decision ────────────────────────────────────────────────────────────

const optionOf = (d, id) => arr(d.options).find((o) => o && o.id === id)

// A diagram of the recommended answer shows under it, under its own title (without a "Recommended:" the
// architect may have written: the answer above already says so); today's and other options' fold into the
// details. `shows` is "current" or an option id; a diagram that names neither shows under the answer when
// the recommended option has none.
function diagramsOf(d) {
  const of = (g) => (txt(g && g.shows) === 'current' ? 'current' : txt(g && g.shows) === txt(d.recommended) ? 'recommended'
    : optionOf(d, txt(g && g.shows)) ? 'other' : 'unknown')
  const gs = arr(d.diagrams).filter((g) => g && typeof g === 'object')
  const draw = (g) => {
    const k = of(g)
    return diagramHtml(k === 'current' ? g : { ...g, shows: '', title: k === 'other' ? `Option ${txt(g.shows)}: ${txt(g.title)}`
      : txt(g.title).replace(/^\s*recommended\s*:\s*/i, '') })
  }
  const rec = gs.filter((g) => of(g) === 'recommended')
  const shown = rec.length ? rec : gs.filter((g) => of(g) === 'unknown')
  return { shown: shown.map(draw).join(''), folded: gs.filter((g) => !shown.includes(g)).map(draw).join('') }
}
const mdField = (name, v) => (txt(v).trim() ? `<div class="f"><h3>${esc(name)}</h3><div class="md">${markdown(v)}</div></div>` : '')

function optionHtml(d, o) {
  const rows = [['Changes', arr(o.components).join(', ')], ['Benefits', o.benefits], ['Disadvantages', o.drawbacks],
    ['How it fails', o.failureModes], ['Running and maintaining it', o.operations], ['Compatibility', o.compatibility],
    ['Effort', o.complexity]].filter(([, v]) => txt(v).trim())
  return `<div class="opt"><p>${o.id === d.recommended ? `${tag('Recommended', 'ok')} ` : ''}${inline(o.summary)} <span class="muted">(${esc(o.id)})</span></p>` +
    (rows.length ? `<dl>${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${inline(v)}</dd>`).join('')}</dl>` : '') + `</div>`
}

// Everything a reviewer may want before answering, folded under the question.
function details(d, e, i) {
  const history = e && arr(e.history).length ? list('History', arr(e.history).map((h) => [h.at, h.state || h.action, h.by, h.why || h.text || h.comment].filter(Boolean).join(' · '))) : ''
  return `<details class="more"><summary>Why, the options, and the evidence</summary><div class="inner">` +
    mdField('The problem', d.problem) + mdField('Why it matters', d.why) + mdField('What the code does today', d.existing) +
    diagramsOf(d).folded +
    (txt(d.example).trim() ? `<div class="f"><h3>For example</h3><pre class="ex">${esc(d.example)}</pre></div>` : '') +
    (arr(d.options).length ? `<div class="f"><h3>Options</h3>${arr(d.options).map((o) => optionHtml(d, o)).join('')}</div>` : '') +
    mdField('What is still uncertain', d.uncertainty) + list('Evidence', d.evidence) + list('Constraints', d.constraints) +
    list('Depends on', d.dependsOn) + field('How it is verified', d.verify) +
    (arr(d.clarifications).length ? `<div class="f"><h3>Questions answered</h3>${arr(d.clarifications).map((c) => `<p><b>${esc(c && c.question)}</b><br>${esc(c && c.answer)}</p>`).join('')}</div>` : '') +
    history +
    `<label class="lbl">A note for the architect (not an answer) <textarea class="comment" name="comment${i}" rows="2"></textarea></label>` +
    `</div></details>`
}

function question(d, e, i, n) {
  const state = (e && e.state) || 'proposed'
  const rec = optionOf(d, d.recommended)
  const tags = [d.class === 'required' ? tag('Needs your decision', 'warn') : '', d.class === 'delegated' ? tag('The engineer may decide') : '',
    STATE_WORDS[state] ? tag(STATE_WORDS[state], state === 'approved' || state === 'delegated' ? 'ok' : 'warn') : ''].filter(Boolean).join(' ')
  const others = arr(d.options).filter((o) => o && o.id !== d.recommended)
  return `<article class="card${d.class === 'required' ? ' req' : ''}" id="d-${esc(d.id)}" data-i="${i}">` +
    `<div class="head"><span class="num">${n}</span><div class="qa"><h2>${esc(d.question)}</h2>` +
    `<p class="rec"><span class="say">Recommended</span>${rec ? inline(rec.summary) : esc(d.recommended)}</p>${tags ? `<p>${tags}</p>` : ''}</div></div>` +
    diagramsOf(d).shown +
    `<div class="act"><div class="btns"><button type="button" class="btn approve" aria-pressed="false">Approve</button>` +
    `<button type="button" class="btn change" aria-expanded="false">Change</button><span class="status muted"></span></div>` +
    `<div class="panel" hidden><fieldset><legend>Instead of the recommendation</legend>` +
    others.map((o) => `<label><input type="radio" name="c${i}" value="select:${esc(o.id)}"> ${inline(o.summary)} <span class="muted">(${esc(o.id)})</span></label>`).join('') +
    `<label><input type="radio" name="c${i}" value="clarify"> Ask a question first</label>` +
    `<label><input type="radio" name="c${i}" value="more"> Something else <select class="other" name="other${i}"><option value="">Choose…</option>` +
    MORE_ACTIONS.map(([v, w]) => `<option value="${v}">${esc(w)}</option>`).join('') + `</select></label></fieldset>` +
    `<label class="lbl txt" hidden><span class="txtlabel">Details</span><textarea class="text" name="text${i}" rows="3"></textarea></label></div></div>` +
    details(d, e, i) + `</article>`
}

function settled(d, e, i) {
  const rec = optionOf(d, d.recommended)
  const by = d.class === 'inherited' ? `Settled by the approved pattern ${esc(d.pattern)}` : 'For your information'
  return `<article class="card" id="d-${esc(d.id)}" data-i="${i}"><h2>${esc(d.question)}</h2>` +
    `<p class="rec"><span class="say">${by}</span>${rec ? inline(rec.summary) : esc(d.recommended)}</p>${diagramsOf(d).shown}${details(d, e, i)}</article>`
}

// ── The page ────────────────────────────────────────────────────────────────

// `decisions` are the plan's, each with its `rev`; `st` is `status()` from decisions.mjs.
export function renderPage(plan, decisions, state, st, { standalone = false } = {}) {
  const ds = ordered(decisions)
  const entry = new Map(arr(state && state.decisions).map((e) => [e.id, e]))
  const doneOf = (d) => ['approved', 'delegated'].includes((entry.get(d.id) || {}).state)
  const open = ds.filter((d) => asks(d) && !doneOf(d))
  const blocking = arr(st && st.blocking).length
  const s = (n, one, many) => `${n} ${n === 1 ? one : many}`
  const sendWord = standalone ? 'Copy answers' : 'Send answers'
  const lead = !open.length ? '<b>Nothing to answer.</b> Every decision here is settled; read them below if you want.'
    : blocking ? `<b>${s(blocking, 'question needs', 'questions need')} your answer before the build can start</b> (marked “Needs your decision”). ` +
      `${open.length - blocking === 1 ? 'The other question goes ahead with its recommendation unless you change it.'
        : open.length > blocking ? `The other ${open.length - blocking} go ahead with their recommendations unless you change them.` : ''}`
    : `<b>Nothing blocks the build.</b> ${open.length === 1 ? 'The question below goes' : `Each of the ${open.length} questions below goes`} ahead with its recommendation unless you change it.`
  const steps = open.length ? `<ol><li>Read each question, its recommended answer and its diagram. “Why, the options, and the evidence” opens the reasons and the other options.</li>` +
    `<li>Press <b>Approve</b>, or <b>Change</b> to choose another option or ask a question.</li>` +
    `<li>Press <b>${sendWord}</b>, then ${standalone ? 'paste them into the session' : 'tell the session “sent”'}.</li></ol>` : ''
  const problems = arr(st && st.contradictions).map((c) => `<li>${esc(c.why)}</li>`).join('')
  const asked = ds.filter(asks), told = ds.filter((d) => !asks(d))
  const data = { decisions: ds.map((d) => ({ id: d.id, rev: d.rev, asks: asks(d), required: d.class === 'required', done: doneOf(d) })),
    key: `masterdevs-decisions:${revOf(ds.map((d) => d.rev))}` }
  const steps0 = arr(plan && plan.steps).length
  const body = `<header><h1>Engineering decisions</h1></header>
<section class="todo" aria-label="What to do"><p>${lead}</p>${steps}</section>
${problems ? `<div class="warnbox"><h2>Answers that conflict</h2><ul>${problems}</ul></div>` : ''}
${txt(plan && plan.summary).trim() || steps0 ? `<details class="about card"><summary>About this plan (${s(steps0, 'step', 'steps')})</summary><div class="md">${markdown(plan && plan.summary)}</div>
<p class="muted">The full plan is <code>plan.json</code> beside this page.</p></details>` : ''}
${asked.length ? `<section class="list" aria-label="Questions"><div class="bar"><h2>${s(asked.length, 'question', 'questions')}</h2>` +
  `<button type="button" class="btn" id="approve-rest">Approve all remaining recommendations</button>` +
  `${blocking ? '<span class="muted">Questions marked “Needs your decision” are left for you.</span>' : ''}</div>` +
  asked.map((d, k) => question(d, entry.get(d.id), ds.indexOf(d), k + 1)).join('') + `</section>` : ''}
${told.length ? `<details class="settled"><summary>Already settled: ${s(told.length, 'decision', 'decisions')}, nothing to answer</summary><div class="list">` +
  told.map((d) => settled(d, entry.get(d.id), ds.indexOf(d))).join('') + `</div></details>` : ''}
${sendBar('<span id="left"></span><button type="button" class="btn" id="jump" hidden>Next question</button>', `<button type="button" class="btn primary" id="send">${sendWord}</button>`)}`
  return pageHtml({ title: 'Decision Review', css: CSS, body, data, client: CLIENT }, { standalone })
}

const CSS = `
.todo { background: var(--surface); border: 2px solid var(--accent); border-radius: 10px; padding: 14px 16px; display: grid; gap: 8px; }
.todo ol { margin: 0; padding-left: 1.3em; display: grid; gap: 2px; }
.md { display: grid; gap: 8px; min-width: 0; } .md ul, .md ol { margin: 0; padding-left: 1.3em; }
.list { display: grid; gap: 14px; } .bar { display: flex; flex-wrap: wrap; gap: 8px 12px; align-items: center; }
.about[open], .settled[open] { display: grid; gap: 12px; } details > summary { cursor: pointer; font-weight: 600; }
.settled > .list { margin-top: 12px; }
.card.req { border-left: 4px solid var(--warn); } .card.is-ok { border-color: var(--ok); } .card.is-changed { border-color: var(--warn); }
.head { display: flex; gap: 12px; align-items: flex-start; } .qa { display: grid; gap: 6px; min-width: 0; }
.num { flex: none; width: 28px; height: 28px; border-radius: 99px; background: var(--code-bg); display: grid; place-items: center; font-weight: 600; }
.rec .say { display: block; font-size: .72rem; letter-spacing: .06em; text-transform: uppercase; color: var(--muted); font-weight: 700; }
.act, .panel { display: grid; gap: 10px; } .btns { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.btn.approve[aria-pressed="true"] { background: var(--ok); color: var(--on-accent); border-color: var(--ok); }
.btn.change[aria-expanded="true"] { border-color: var(--warn); }
fieldset { border: 1px solid var(--line); border-radius: 8px; padding: 8px 12px 12px; margin: 0; display: grid; gap: 8px; min-width: 0; }
legend { font-weight: 600; padding: 0 4px; } fieldset select { width: auto; margin-left: 4px; }
.more .inner { display: grid; gap: 14px; padding-top: 12px; } .card > *, .inner > *, .act > * { min-width: 0; }
.opt { border-top: 1px solid var(--line); padding-top: 8px; margin-top: 8px; }
`

// Runs in the page. Text is written with textContent; nothing from the data reaches innerHTML.
const CLIENT = `(function () {
  ${openOf}
  ${approveRest}
  ${payloadOf}
  var data = JSON.parse(document.getElementById('data').textContent), ds = data.decisions
  var SEND = document.getElementById('send').textContent
  var answers = {}
  try { answers = JSON.parse(localStorage.getItem(data.key) || '{}') || {} } catch (e) { answers = {} }
  function save() { try { localStorage.setItem(data.key, JSON.stringify(answers)) } catch (e) {} }
  var NEEDS_TEXT = { constrain: 'Your constraints', custom: 'The option you propose', clarify: 'Your question', redesign: 'What to change', reject: 'Why (optional)', delegate: 'Limits for the engineer (optional)', defer: 'Until when (optional)' }
  var SAID = { approve: 'Approved', select: 'Another option chosen', clarify: 'Question asked', constrain: 'Approved with constraints', custom: 'Another option proposed', redesign: 'Redesign asked for', delegate: 'Left to the engineer', defer: 'Decided later', reject: 'Rejected' }
  function card(i) { return document.querySelector('.card[data-i="' + i + '"]') }
  function paint(i) {
    var d = ds[i], c = card(i), a = answers[d.id] || {}
    if (!c || !d.asks) return
    var open = openOf([d], answers).length > 0
    var approve = c.querySelector('.approve'), change = c.querySelector('.change'), panel = c.querySelector('.panel')
    approve.setAttribute('aria-pressed', a.action === 'approve' ? 'true' : 'false')
    approve.textContent = a.action === 'approve' ? 'Approved ✓' : 'Approve'
    var changing = !!a.action && a.action !== 'approve' || panel.getAttribute('data-open') === '1'
    panel.hidden = !changing
    change.setAttribute('aria-expanded', changing ? 'true' : 'false')
    var mode = a.action === 'select' ? 'select:' + (a.option || '') : a.action === 'clarify' ? 'clarify' : a.action && a.action !== 'approve' ? 'more' : panel.getAttribute('data-mode') || ''
    Array.prototype.forEach.call(c.querySelectorAll('input[type=radio]'), function (r) { r.checked = r.value === mode })
    var other = c.querySelector('.other')
    other.value = mode === 'more' ? a.action : ''
    var tl = c.querySelector('.txt'), need = NEEDS_TEXT[a.action]
    tl.hidden = !need
    if (need) tl.querySelector('.txtlabel').textContent = need
    c.classList.toggle('is-ok', a.action === 'approve' || (!a.action && d.done))
    c.classList.toggle('is-changed', !!a.action && a.action !== 'approve')
    c.querySelector('.status').textContent = a.action === 'approve' ? '' : a.action ? SAID[a.action] + (open ? ': needs details' : '') : d.done ? 'Approved earlier' : ''
  }
  function set(i, action, option) {
    var a = answers[ds[i].id] || (answers[ds[i].id] = {})
    a.action = action
    if (option) a.option = option; else delete a.option
    save(); paint(i); count()
  }
  function count() {
    var asks = ds.filter(function (d) { return d.asks }).length, open = openOf(ds, answers)
    document.getElementById('left').textContent = open.length ? (asks - open.length) + ' of ' + asks + ' answered' : asks ? 'All answered. Press ' + SEND + '.' : ''
    document.getElementById('jump').hidden = !open.length
    var rest = document.getElementById('approve-rest')
    if (rest) rest.hidden = !open.some(function (d) { return !d.required })
  }
  ds.forEach(function (d, i) {
    var c = card(i), a = answers[d.id] || {}
    if (!c) return
    var comment = c.querySelector('.comment')
    comment.value = a.comment || ''
    comment.addEventListener('input', function () { (answers[d.id] || (answers[d.id] = {})).comment = comment.value; save() })
    if (!d.asks) return
    var panel = c.querySelector('.panel'), text = c.querySelector('.text'), other = c.querySelector('.other')
    text.value = a.text || ''
    c.querySelector('.approve').addEventListener('click', function () {
      panel.removeAttribute('data-open'); panel.removeAttribute('data-mode')
      set(i, (answers[d.id] || {}).action === 'approve' ? '' : 'approve')
    })
    c.querySelector('.change').addEventListener('click', function () {
      var now = answers[d.id] || {}
      if (panel.hidden) { panel.setAttribute('data-open', '1'); if (now.action === 'approve') set(i, ''); else paint(i) }
      else { panel.removeAttribute('data-open'); panel.removeAttribute('data-mode'); set(i, '') }
    })
    Array.prototype.forEach.call(c.querySelectorAll('input[type=radio]'), function (r) {
      r.addEventListener('change', function () {
        panel.setAttribute('data-mode', r.value)
        if (r.value.indexOf('select:') === 0) set(i, 'select', r.value.slice(7))
        else if (r.value === 'clarify') set(i, 'clarify')
        else set(i, other.value || '')
      })
    })
    other.addEventListener('change', function () { set(i, other.value || '') })
    text.addEventListener('input', function () { (answers[d.id] || (answers[d.id] = {})).text = text.value; save(); paint(i); count() })
    paint(i)
  })
  var rest = document.getElementById('approve-rest')
  if (rest) rest.addEventListener('click', function () {
    var n = approveRest(ds, answers)
    save(); ds.forEach(function (d, i) { paint(i) }); count()
    review.say('Approved ' + n + (n === 1 ? ' recommendation' : ' recommendations') + '. Press ' + SEND + ' when you are ready.', 'ok')
  })
  document.getElementById('jump').addEventListener('click', function () {
    var next = openOf(ds, answers)[0], c = next && card(ds.indexOf(next))
    if (c) { c.scrollIntoView({ block: 'center' }); c.querySelector('.approve').focus({ preventScroll: true }) }
  })
  document.getElementById('send').addEventListener('click', function () { review.send(payloadOf(ds, answers, true, review.minutes()), true) })
  count()
})()`
