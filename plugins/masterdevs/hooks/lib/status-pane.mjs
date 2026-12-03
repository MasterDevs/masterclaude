// What the status pane draws, as plain lines: { text, tone }. Pure, so the scenario script checks the
// exact layout the pane shows, and register.js only maps lines to Text elements.
//
//   Implement · 41m 12s
//   Step 3 of 7 · Add the shortcut listener
//   ETA ~5:40 PM (5:25 PM–6:10 PM, from 28 past runs)
//   next: Iterate → another round (only if blocking findings) → Polish (if needed)
//
// Each fact is said once. The pane's own title names the product, a run that is running does not say
// so, and one live agent adds nothing to the phase it is in, so it gets no line of its own. Agents get
// a line each only when two or more run at once (Verify beside Review):
//
//   VERIFIER · verify:1.0                             2m 14s
//     Step 2 of 4 · Run the criteria checks
//   REVIEWER · review:reviewer:1                      1m 50s
//
// Every line is cut to the body's width, so nothing wraps.

import { duration, fit, mins } from './run-status.mjs'
import { etaText, localClock } from './eta.mjs'

const line = (text, tone = 'normal') => ({ text, tone })

// "LEFT ... RIGHT" in `width` cells; the right side wins when space runs out.
function spread(left, right, width) {
  if (right.length >= width) return fit(right, width)
  const room = width - right.length - 1
  const l = fit(left, room)
  return `${l}${' '.repeat(Math.max(1, width - l.length - right.length))}${right}`
}

const stepText = (mark) => `${mark.kind === 'fix' ? 'Fix' : 'Step'} ${mark.step} of ${mark.of} · ${mark.title}`

// One of several agents running at once: who it is and for how long, then the step it marked.
function sectionFor(agent, width, progress) {
  const name = `${agent.role} · ${agent.label}${agent.retry ? ' (retry)' : ''}`
  const time = agent.elapsedMs == null ? 'unknown' : duration(agent.elapsedMs)
  const mark = agent.agentId ? progress?.[agent.agentId] : null
  const step = mark ? [line(`  ${fit(stepText(mark), Math.max(1, width - 2))}`, 'normal')] : []
  return [line(spread(name, time, width), 'header'), ...step]
}

// view: what the last refresh recorded (see register.js `refresh`).
// rows: the body's height; sections that do not fit are counted, not squeezed.
// clock: formats epoch ms as a local time of day, to the minute (injected so tests do not depend on
// the time zone).
// progress: step markers by agent id (see activity.mjs `progressOf`).
export function paneLines({ view, progress = {}, width = 60, rows = 24, clock = localClock }) {
  const w = Math.max(10, Math.floor(width))
  const out = []
  if (!view || view.kind === 'starting') return [line(fit('looking for this session’s run…', w), 'dim')]
  if (view.kind === 'unavailable') {
    return [
      line(fit('status unavailable', w), 'title'),
      line(fit(view.reason || 'run records could not be read', w), 'dim'),
    ]
  }
  if (view.kind === 'none') {
    return [
      line(fit('no run in this session', w), 'title'),
      line(fit(view.reason || 'Start one with /masterdevs:feature.', w), 'dim'),
    ]
  }

  const m = view.model
  const lc = m.lifecycle
  const live = lc.terminal ? [] : m.live
  // One live agent is the phase itself: its step goes under the headline and it gets no section.
  const only = live.length === 1 ? live[0] : null
  const total = m.elapsed.ms == null ? 'time unknown' : duration(m.elapsed.ms)
  const head = [m.phase || 'starting', only?.retry ? 'retry' : null, lc.terminal ? lc.text : null, total]
  out.push(line(fit(head.filter(Boolean).join(' · '), w), lc.terminal && /BLOCKED|failed|error/i.test(lc.text) ? 'warn' : 'title'))
  const mark = only?.agentId ? progress?.[only.agentId] : null
  if (mark) out.push(line(fit(stepText(mark), w), 'normal'))

  const eta = lc.terminal ? null : etaText(view.eta, view.now, clock)
  if (eta) out.push(line(fit(eta, w), view.eta?.at == null || view.eta?.overdue ? 'dim' : 'normal'))

  // Said only when it is news. A long quiet spell is worth saying, but it is not proof of a stall: a
  // test suite can be silent.
  const facts = []
  if (view.stale) facts.push(`showing the last good read (source unreadable: ${view.problem || 'unknown'})`)
  if (!lc.terminal && m.sourceAgeMs != null && mins(m.sourceAgeMs) >= 10) {
    facts.push(`no recorded progress for ${mins(m.sourceAgeMs)}m — may still be working`)
  }
  if (facts.length) out.push(line(fit(facts.join(' · '), w), view.stale ? 'warn' : 'dim'))
  if (m.next.length) out.push(line(fit(`next: ${m.next.join(' → ')}`, w), 'dim'))

  // Sections that do not fit are counted, not squeezed, and the pane never draws past its rows.
  const sections = only ? [] : live.map((a) => sectionFor(a, w, progress))
  let room = Math.max(0, Math.floor(rows) - out.length)
  if (!sections.length || room < 2) return out
  out.push(line('', 'dim'))
  room -= 1
  let shown = 0
  for (const s of sections) {
    const keep = sections.length - shown - 1 > 0 ? 1 : 0 // a row for the count while more remain
    if (s.length + keep <= room) {
      out.push(...s)
      room -= s.length
      shown += 1
      continue
    }
    // Not even one whole section fits: its header alone.
    if (shown === 0 && 1 + keep <= room) {
      out.push(s[0])
      shown = 1
    }
    break
  }
  if (shown < sections.length) {
    out.push(line(fit(`+${sections.length - shown} more agent(s) running — enlarge the pane to see them`, w), 'dim'))
  }
  return out
}
