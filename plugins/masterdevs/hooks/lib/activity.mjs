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

// The review page the session just published: the document that now waits for the person. Only a page
// that review-page.mjs wrote is accepted (its file name says which document it is), and only an artifact
// link is kept, so nothing else from the call can reach the drawing. `review/review.html` is the one
// document a worktree has for all its reviews: it holds every design, plan and batch as a tab.
const REVIEW_FILE = /(?:^|\/)(?:review-(design|plan|changes)(?:-b(\d{1,3}))?|review\/(review))\.html$/
const ARTIFACT_URL = /https:\/\/claude\.ai\/(?:code\/)?artifact\/[A-Za-z0-9_-]{1,64}/
export function reviewOf(tool, input = {}, answer = {}) {
  if (clean(tool) !== 'Artifact' || (input?.action && input.action !== 'publish') || input?.asset) return null
  const m = REVIEW_FILE.exec(String(input?.file_path || ''))
  if (!m || !answer || answer.isError || answer.deny) return null
  const record = typeof answer.result?.url === 'string' ? answer.result.url : ''
  const url = (ARTIFACT_URL.exec(record) || ARTIFACT_URL.exec(String(answer.text || '')) || [])[0]
  if (!url) return null
  return { url, kind: m[1] || 'document', batch: m[2] ? Number(m[2]) : null }
}

export function reviewLabel(review) {
  if (review?.kind === 'document') return 'Open the review document'
  if (review?.kind === 'design') return 'Review the design contract'
  if (review?.kind === 'plan') return 'Review the plan'
  return review?.batch ? `Review batch ${review.batch}` : 'Review the changes'
}
