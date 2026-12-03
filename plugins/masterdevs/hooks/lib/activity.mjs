// What a workflow agent's own tool calls say about where it is: the plan step it marked. Pure — the
// pane hands it each observed call and keeps the marks it returns.
//
// Only this marker is read from a call. The pane does not show the calls themselves, so nothing else
// about them (command, code, file, result) is kept.

import { clean, short } from './run-status.mjs'

// A build agent marks each plan step as it begins by creating <runDir>/progress/<label>-<k>.txt holding
// one line, "Step 3 of 7: Add the shortcut listener" (feature-loop.js `progressRule`). Only that exact
// shape is accepted; the title is cleaned and cut like any other line.
const PROGRESS_FILE = /\/progress\/[A-Za-z0-9-]{1,64}-\d{1,3}\.txt$/
export function progressOf(tool, input = {}) {
  if (clean(tool) !== 'Write' || !PROGRESS_FILE.test(String(input?.file_path || ''))) return null
  const m = /^(Step|Fix) (\d{1,3}) of (\d{1,3}): (.+)$/.exec(String(input?.content || '').trim().split('\n')[0])
  if (!m) return null
  const step = Number(m[2])
  const of = Number(m[3])
  const title = short(m[4], 80)
  if (step < 1 || step > of || !title) return null
  return { kind: m[1].toLowerCase(), step, of, title }
}
