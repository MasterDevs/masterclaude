// The shared shell of the review pages (decisions.mjs and structure.mjs): escaping, theme, diagrams, and
// the one action that sends a reviewer's answers back to the session.
//
// Every value a page shows is untrusted: an agent or an extractor wrote it, and it can quote code or user
// text. Text is HTML-escaped here, the embedded data block escapes "<" and ">", and page scripts write text
// with textContent only. Diagrams are Mermaid source in `<pre class="mermaid">`: a Claude artifact draws
// them itself; a standalone page (Codex, a local file) loads Mermaid from a pinned CDN build, and without a
// network shows the source and the parts list, which name the same things.

import { revOf } from './harness.mjs'

export const arr = (v) => (Array.isArray(v) ? v : [])
export const txt = (v) => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '')
export const esc = (v) => txt(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
export const jsonForScript = (v) => JSON.stringify(v).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026')
  .replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')
export const tag = (word, tone = '') => `<span class="tag${tone ? ` ${tone}` : ''}">${esc(word)}</span>`
export const field = (name, value) => (txt(value).trim() ? `<div class="f"><h3>${esc(name)}</h3><p>${esc(value)}</p></div>` : '')
export const list = (name, values) => (arr(values).length ? `<div class="f"><h3>${esc(name)}</h3><ul>${arr(values).map((v) => `<li>${esc(v)}</li>`).join('')}</ul></div>` : '')
// Agent text often carries a little Markdown. This shows a safe part of it — paragraphs, "-" and "1." lists,
// **bold** and `code` — and escapes the text first, so nothing else in it becomes markup.
export const inline = (v) => esc(v).replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
export function markdown(v) {
  const out = []
  let open = ''
  const close = () => { if (open) out.push(`</${open}>`); open = '' }
  for (const line of txt(v).split(/\r?\n/)) {
    const item = line.match(/^\s*(?:([-*])|\d+[.)])\s+(.*)$/)
    if (item) {
      const kind = item[1] ? 'ul' : 'ol'
      if (open !== kind) { close(); out.push(`<${kind}>`); open = kind }
      out.push(`<li>${inline(item[2])}</li>`)
    } else {
      close()
      if (line.trim()) out.push(`<p>${inline(line)}</p>`)
    }
  }
  close()
  return out.join('')
}
const MERMAID = 'https://cdn.jsdelivr.net/npm/mermaid@10.9.1/dist/mermaid.min.js'

// ── Diagrams ────────────────────────────────────────────────────────────────
//
// One shape for every diagram: { kind: flow|sequence|state|entity, title, shows?, nodes, edges }.
// A node is { id, label, ref?, url?, change?: new|changed|removed|same, inferred? }; an edge is
// { from, to, label?, ref?, change?, inferred?, group? }. Edges that share a `group` in a sequence run in
// parallel. An edge's change and inference are part of its label, so every diagram type can show them.

const label = (s) => txt(s).replace(/["\n\r;#]/g, ' ').trim() || '?'
const edgeLabel = (e) => [txt(e.label), e.change && e.change !== 'same' ? e.change : '', e.inferred ? 'inferred' : '']
  .filter(Boolean).map(label).join(', ')
export function mermaidOf(g) {
  const nodes = arr(g && g.nodes).filter((n) => n && txt(n.id))
  const id = (s) => `n${revOf(s)}`
  const named = (n) => `${label(n.label || n.id)}${n.inferred ? ' (inferred)' : ''}`
  const edges = arr(g && g.edges).filter((e) => e && txt(e.from) && txt(e.to))
  const kind = txt(g && g.kind)
  if (kind === 'sequence') {
    const out = ['sequenceDiagram', ...nodes.map((n) => `  participant ${id(n.id)} as ${named(n)}`)]
    const msg = (e, pad) => `${pad}${id(e.from)}->>${id(e.to)}: ${edgeLabel(e) || ' '}`
    for (let i = 0; i < edges.length;) {
      const group = txt(edges[i].group)
      let n = 1
      while (group && i + n < edges.length && txt(edges[i + n].group) === group) n++
      if (n > 1) out.push('  par', ...edges.slice(i, i + n).flatMap((e, k) => [...(k ? ['  and'] : []), msg(e, '    ')]), '  end')
      else out.push(msg(edges[i], '  '))
      i += n
    }
    return out.join('\n')
  }
  if (kind === 'state') {
    return ['stateDiagram-v2', ...nodes.map((n) => `  state "${named(n)}" as ${id(n.id)}`),
      ...edges.map((e) => `  ${id(e.from)} --> ${id(e.to)}${edgeLabel(e) ? ` : ${edgeLabel(e)}` : ''}`)].join('\n')
  }
  if (kind === 'entity') {
    const ent = (s) => { const n = nodes.find((x) => x.id === s); return `${label(n ? n.label || s : s)}${n && n.inferred ? ' inferred' : ''}`.replace(/\W+/g, '_') }
    return ['erDiagram', ...nodes.map((n) => `  ${ent(n.id)} {\n    string ${n.change && n.change !== 'same' ? n.change : txt(n.ref) ? 'ref' : 'id'}\n  }`),
      ...edges.map((e) => `  ${ent(e.from)} ||--o{ ${ent(e.to)} : "${edgeLabel(e) || 'has'}"`)].join('\n')
  }
  const lines = ['flowchart LR', ...nodes.map((n) => `  ${id(n.id)}["${named(n)}"]`),
    ...edges.map((e) => `  ${id(e.from)} ${e.inferred ? '-.->' : '-->'}${edgeLabel(e) ? `|"${edgeLabel(e)}"|` : ''} ${id(e.to)}`),
    '  classDef new stroke:#2e8b57,stroke-width:3px', '  classDef changed stroke:#c77700,stroke-width:3px',
    '  classDef removed stroke:#c0392b,stroke-dasharray:4 3', '  classDef inferred stroke-dasharray:6 4']
  for (const n of nodes) {
    const c = ['new', 'changed', 'removed'].includes(n.change) ? n.change : n.inferred ? 'inferred' : ''
    if (c) lines.push(`  class ${id(n.id)} ${c}`)
    if (/^https:\/\//.test(txt(n.url))) lines.push(`  click ${id(n.id)} href "${txt(n.url).replace(/"/g, '%22')}" _blank`)
  }
  return lines.join('\n')
}

const where = (x) => (x.url && /^https:\/\//.test(x.url) ? ` — <a href="${esc(x.url)}">${esc(x.ref || x.url)}</a>` : x.ref ? ` — <code>${esc(x.ref)}</code>` : '')
export function diagramHtml(g) {
  const parts = arr(g.nodes).map((n) => `<li><b>${esc(n.label || n.id)}</b>${n.change && n.change !== 'same' ? ` ${tag(n.change)}` : ''}${n.inferred ? ` ${tag('inferred')}` : ''}${where(n)}</li>`).join('')
  const links = arr(g.edges).filter((e) => e.ref || e.inferred || (e.change && e.change !== 'same'))
    .map((e) => `<li>${esc(e.from)} → ${esc(e.to)}${e.label ? ` (${esc(e.label)})` : ''}${e.change && e.change !== 'same' ? ` ${tag(e.change)}` : ''}${e.inferred ? ` ${tag('inferred')}` : ''}${where(e)}</li>`).join('')
  const shows = txt(g.shows) === 'current' ? 'Today' : txt(g.shows) === 'base' ? 'Before' : txt(g.shows) === 'head' ? 'After' : txt(g.shows) ? `Option ${esc(g.shows)}` : ''
  return `<figure class="dg"><figcaption>${shows ? `${tag(shows)} ` : ''}${esc(g.title)}</figcaption>` +
    `<pre class="mermaid">${esc(mermaidOf(g))}</pre>` +
    `<details><summary>Parts and where they are in the code</summary><ul>${parts}${links}</ul></details></figure>`
}

// ── The page ────────────────────────────────────────────────────────────────

// An artifact page carries no document skeleton (the host adds it); a standalone page does, and loads Mermaid.
export function pageHtml({ title, css = '', body, data, client }, { standalone = false } = {}) {
  const page = `<title>${esc(title)}</title>
<meta name="claude:viewport-fit-sides" content="cover">
<style>${CSS}${css}</style>
<main class="page">
<nav class="tools"><button type="button" id="theme" class="btn" aria-pressed="false">Dark mode</button></nav>
${body}
<textarea id="copied" readonly hidden></textarea>
</main>
<script id="data" type="application/json">${jsonForScript(data)}</script>
<script>${SEND_CLIENT}</script>
<script>${THEME_CLIENT}</script>
<script>${client}</script>`
  if (!standalone) return page
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `</head><body>${page}<script src="${MERMAID}"></script><script>${DRAW_CLIENT}</script></body></html>`
}

// The theme button. The page follows the viewer's setting until the button is pressed; then the choice
// is kept in this browser only. A host that sets data-theme itself (a Claude artifact) still wins on
// its next change, and the label follows it.
const THEME_CLIENT = `(function () {
  var root = document.documentElement, b = document.getElementById('theme'), dark = matchMedia('(prefers-color-scheme: dark)')
  function now() { return root.getAttribute('data-theme') || (dark.matches ? 'dark' : 'light') }
  function label() { var d = now() === 'dark'; b.textContent = d ? 'Light mode' : 'Dark mode'; b.setAttribute('aria-pressed', String(d)) }
  try { var kept = localStorage.getItem('review-theme'); if (kept === 'dark' || kept === 'light') root.setAttribute('data-theme', kept) } catch (e) {}
  b.addEventListener('click', function () {
    var t = now() === 'dark' ? 'light' : 'dark'
    root.setAttribute('data-theme', t)
    try { localStorage.setItem('review-theme', t) } catch (e) {}
  })
  new MutationObserver(function () { label(); if (window.drawDiagrams) window.drawDiagrams() }).observe(root, { attributes: true, attributeFilter: ['data-theme'] })
  dark.addEventListener('change', function () { label(); if (window.drawDiagrams) window.drawDiagrams() })
  label()
})()`

// A standalone page draws its own diagrams. Each is drawn off-page under a name of its own and kept per
// theme, so a theme change swaps in the drawing for the new colors. Redrawing in place reused the first
// drawing's element names and mixed diagrams together.
const DRAW_CLIENT = `(function () {
  var pres = [].slice.call(document.querySelectorAll('pre.mermaid')), kept = { light: [], dark: [] }, seq = 0
  pres.forEach(function (p) { p.setAttribute('data-src', p.textContent) })
  var busy = Promise.resolve()
  window.drawDiagrams = function () {
    busy = busy.then(function () {
      var t = document.documentElement.getAttribute('data-theme') || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
      mermaid.initialize({ startOnLoad: false, theme: t === 'dark' ? 'dark' : 'default' })
      return pres.reduce(function (chain, p, i) {
        return chain.then(function () {
          if (kept[t][i]) { p.innerHTML = kept[t][i]; return }
          return mermaid.render('diagram-' + (seq++), p.getAttribute('data-src'))
            .then(function (r) { kept[t][i] = r.svg; p.innerHTML = r.svg }, function () {})
        })
      }, Promise.resolve())
    }).catch(function () {})
  }
  window.drawDiagrams()
})()`

// The footer every review page ends with: a status line, then its buttons.
export const sendBar = (lead, buttons) => `<footer class="send">${lead}<span id="say" role="status"></span>${buttons}</footer>`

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
p { margin: 0; } .muted { color: var(--muted); } .lede { font-size: 1.05rem; max-width: 68ch; } a { color: var(--accent); }
code, pre { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: .85em; }
pre { background: var(--code-bg); padding: 10px; border-radius: 6px; overflow-x: auto; margin: 0; }
.counts { list-style: none; padding: 0; margin: 12px 0; display: flex; flex-wrap: wrap; gap: 8px; }
.counts li { background: var(--surface); border: 1px solid var(--line); border-radius: 6px; padding: 4px 10px; }
.counts li.warn { border-color: var(--warn); } .counts li.bad { border-color: var(--bad); } .counts li.ok { border-color: var(--ok); }
.warnbox { background: var(--bad-soft); border: 1px solid var(--bad); border-radius: 8px; padding: 12px; }
.overview, .card { background: var(--surface); border: 1px solid var(--line); border-radius: 10px; padding: 16px; min-width: 0; }
.overview ol { margin: 8px 0 0; padding-left: 1.4em; display: grid; gap: 6px; } .overview a { color: var(--fg); }
.cards { display: grid; gap: 20px; } .card { display: grid; gap: 14px; }
.tag { display: inline-block; font-size: .75rem; border: 1px solid var(--line); border-radius: 99px; padding: 1px 8px; }
.tag.ok { background: var(--ok-soft); border-color: var(--ok); } .tag.warn { background: var(--warn-soft); border-color: var(--warn); }
.tag.bad { background: var(--bad-soft); border-color: var(--bad); }
.f ul { margin: 0; padding-left: 1.2em; } dl { display: grid; grid-template-columns: max-content 1fr; gap: 4px 12px; margin: 8px 0 0; }
dt { color: var(--muted); } dd { margin: 0; min-width: 0; } @media (max-width: 520px) { dl { grid-template-columns: 1fr; } }
.dg { margin: 0; display: grid; gap: 6px; overflow-x: auto; min-width: 0; } .dg code, dd code, li code { overflow-wrap: anywhere; } .dg pre.mermaid { background: transparent; }
.lbl { display: grid; gap: 4px; font-weight: 600; } select, textarea, input[type=search] { font: inherit; color: var(--fg); background: var(--bg); border: 1px solid var(--line); border-radius: 6px; padding: 6px; width: 100%; }
[hidden] { display: none !important; }
.btn { font: inherit; padding: 6px 14px; border-radius: 6px; border: 1px solid var(--line); background: var(--surface); color: var(--fg); cursor: pointer; }
.tools { display: flex; justify-content: flex-end; margin-bottom: -12px; }
.btn.primary { background: var(--accent); color: var(--on-accent); border-color: var(--accent); }
.send { position: sticky; bottom: 0; display: flex; flex-wrap: wrap; gap: 8px; align-items: center; background: var(--surface); border: 1px solid var(--line); border-radius: 10px; padding: 10px 12px; }
#say { flex: 1 1 200px; } #say.ok { color: var(--ok); } #say.bad { color: var(--bad); }
#copied { width: 100%; min-height: 8rem; }
`

// Runs in the page before the page's own script, and gives it `review.send(payload, final)` and
// `review.copy(payload)`. A Claude artifact sends to its database document `responses/latest`; anywhere
// else, and whenever sending fails, the reviewer copies the answers into the session.
const SEND_CLIENT = `window.review = (function () {
  var db = null
  function say(t, tone) { var s = document.getElementById('say'); s.textContent = t; s.className = tone || '' }
  function copy(p, lead) {
    var text = JSON.stringify(p, null, 2), box = document.getElementById('copied')
    lead = lead || ''
    function fallback() { box.hidden = false; box.value = text; box.select(); say(lead + 'Copy is blocked here: select the text below and paste it into the session.', 'bad') }
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(function () { say(lead + 'Copied. Paste it into the session.', lead ? 'bad' : 'ok') }, fallback)
      else fallback()
    } catch (e) { fallback() }
  }
  function send(p, final) {
    if (!db) { copy(p); return }
    say('Sending.')
    Promise.resolve(db.doc('responses/latest').set(p)).then(function () {
      say((final ? 'Sent. ' : 'Draft sent. ') + 'Tell the session "sent".', 'ok')
    }, function (e) { copy(p, 'Not sent (' + (e && e.message ? e.message : 'unknown error') + '). ') })
  }
  try {
    if (window.claude && typeof window.claude.use === 'function') {
      Promise.resolve(window.claude.use('db')).then(function (d) { db = d || null }, function () { db = null })
    }
  } catch (e) { db = null }
  return { say: say, copy: copy, send: send, started: Date.now(), minutes: function () { return Math.round((Date.now() - this.started) / 6000) / 10 } }
})()`
