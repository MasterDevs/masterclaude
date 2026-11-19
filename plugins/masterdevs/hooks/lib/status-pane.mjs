// What the status pane draws, as plain lines: { text, tone }. Pure, so the scenario script checks the
// exact layout the pane shows, and register.js only maps lines to Text elements.
//
//   MasterDevs · Implement · step 3 of 7 · running · 41m 12s
//   ETA ~5:40 PM (5:25 PM–6:10 PM, from 28 past runs)
//   last progress 12s ago
//   next: Iterate → another round (only if blocking findings) → Polish (if needed)
//
//   ENGINEER · implement:1                   ELAPSED 2m 14s
//   Step 3 of 7 · Add the shortcut listener
//
// Only where the run is, when it should end, and what that estimate rests on: a feed of each agent's
// tool calls was noise beside those. Every line is cut to the body's width, so nothing wraps: an
// agent's section is its header plus, when it marked one, the plan step it is on.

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

function sectionFor(agent, width, progress) {
  const name = `${agent.role} · ${agent.label}${agent.retry ? ' (retry)' : ''}`
  const time = agent.elapsedMs == null ? 'unknown' : duration(agent.elapsedMs)
  // On a narrow pane the role matters more than the word "ELAPSED".
  const right = name.length + 9 + time.length <= width ? `ELAPSED ${time}` : time
  const mark = agent.agentId ? progress?.[agent.agentId] : null
  const step = mark ? [line(fit(`${mark.kind === 'fix' ? 'Fix' : 'Step'} ${mark.step} of ${mark.of} · ${mark.title}`, width), 'title')] : []
  return [line(spread(name, right, width), 'header'), ...step]
}

// view: what the last refresh recorded (see register.js `refresh`).
// rows: the body's height; sections that do not fit are counted, not squeezed.
// clock: formats epoch ms as a local time of day, to the minute (injected so tests do not depend on
// the time zone).
// progress: step markers by agent id (see activity.mjs `progressOf`).
export function paneLines({ view, progress = {}, width = 60, rows = 24, clock = localClock }) {
  const w = Math.max(10, Math.floor(width))
  const out = []
  if (!view || view.kind === 'starting') return [line(fit('MasterDevs · looking for this session’s run…', w), 'dim')]
  if (view.kind === 'unavailable') {
    return [
      line(fit('MasterDevs · status unavailable', w), 'title'),
      line(fit(view.reason || 'run records could not be read', w), 'dim'),
    ]
  }
  if (view.kind === 'none') {
    return [
      line(fit('MasterDevs · no run in this session', w), 'title'),
      line(fit(view.reason || 'Start one with /masterdevs:feature.', w), 'dim'),
    ]
  }

  const m = view.model
  const lc = m.lifecycle
  const total = m.elapsed.ms == null ? 'time unknown' : duration(m.elapsed.ms)
  // The step a live build agent said it is on, so the headline reads "Implement · step 3 of 7".
  const marked = lc.terminal ? null : m.live.map((a) => a.agentId && progress?.[a.agentId]).find(Boolean)
  const where = marked ? `${m.phase || 'starting'} · ${marked.kind} ${marked.step} of ${marked.of}` : (m.phase || 'starting')
  out.push(line(fit(`MasterDevs · ${where} · ${lc.text} · ${total}`, w), lc.terminal && /BLOCKED|failed|error/i.test(lc.text) ? 'warn' : 'title'))

  // The estimate gets its own line: it is the one people look for first.
  const eta = lc.terminal ? null : etaText(view.eta, view.now, clock)
  if (eta) out.push(line(fit(eta, w), view.eta?.at == null || view.eta?.overdue ? 'dim' : 'normal'))

  const facts = []
  if (view.stale) facts.push(`showing the last good read (source unreadable: ${view.problem || 'unknown'})`)
  if (!lc.terminal) {
    if (m.sourceAgeMs == null) facts.push('no progress recorded yet')
    // A long quiet spell is worth saying, but it is not proof of a stall: a test suite can be silent.
    else if (mins(m.sourceAgeMs) >= 10) facts.push(`no recorded progress for ${mins(m.sourceAgeMs)}m — may still be working`)
    else facts.push(`last progress ${duration(m.sourceAgeMs)} ago`)
  }
  if (facts.length) out.push(line(fit(facts.join(' · '), w), view.stale ? 'warn' : 'dim'))
  if (m.next.length) out.push(line(fit(`next: ${m.next.join(' → ')}`, w), 'dim'))

  const sections = m.live.length
    ? m.live.map((a) => sectionFor(a, w, progress))
    : (m.lastFinished && lc.terminal
      ? [sectionFor({ ...m.lastFinished, retry: false }, w, progress)]
      : [])
  let room = Math.max(0, Math.floor(rows) - out.length)
  let shown = 0
  for (const s of sections) {
    const remaining = sections.length - shown - 1
    // Leave a row to say how many were left out, unless this is the last one.
    const need = s.length + 1 + (remaining > 0 ? 1 : 0)
    if (need > room) {
      if (shown === 0 && room >= 3) {
        // Not even one full section fits: keep its header, and its step marker if there is room.
        const lines = Math.max(1, room - 2 - (remaining > 0 ? 1 : 0))
        out.push(line('', 'dim'), s[0], ...s.slice(1).slice(-lines))
        shown = 1
      }
      break
    }
    out.push(line('', 'dim'), ...s)
    room -= s.length + 1
    shown += 1
  }
  if (shown < sections.length) {
    out.push(line(fit(`+${sections.length - shown} more agent(s) running — enlarge the pane to see them`, w), 'dim'))
  }
  return out
}
