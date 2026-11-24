#!/usr/bin/env node
// Model-free checks for the run-status model shared by the CLI and the live status pane.
//
// Pure functions over synthetic, sanitized fixtures: no Claude session, no real run records. What the
// pane does inside a host (timers, panes, the session it binds to) is checked by
// plugins/masterdevs/hooks/status.test.ts under `claude plugin test plugins/masterdevs`.
//
//   node scripts/run-status-scenarios.mjs        # exit 1 on any failure

import assert from 'node:assert/strict'

import {
  headline, lifecycle, nextStages, relatedRuns, roleOf, runElapsed, selectRun, statusLines, summarize, viewFor,
} from '../plugins/masterdevs/hooks/lib/run-status.mjs'
import { progressOf } from '../plugins/masterdevs/hooks/lib/activity.mjs'
import { journalRecord, locateSessionDir, projectSlug, readSessionRuns } from '../plugins/masterdevs/hooks/lib/run-source.mjs'
import { paneLines } from '../plugins/masterdevs/hooks/lib/status-pane.mjs'
import { addRuns, estimate, etaText, kindOf, MAX_RUNS, runSpans, scanPastRuns } from '../plugins/masterdevs/hooks/lib/eta.mjs'

const T0 = 1_800_000_000_000
const phase = (index, title) => ({ type: 'workflow_phase', index, title })
const agent = (o) => ({ type: 'workflow_agent', attempt: 1, state: 'progress', startedAt: T0 - 60_000, lastProgressAt: T0 - 1_000, ...o })
const run = (o = {}) => ({
  workflowName: 'masterdevs-feature-loop', runId: 'r1', status: 'running', startTime: T0 - 600_000,
  result: null, args: { runDir: '/runs/r1' },
  workflowProgress: [phase(1, 'Research'), phase(2, 'Plan'), phase(3, 'Implement'), phase(5, 'Verify'), phase(6, 'Review'), phase(8, 'Polish'), ...(o.agents || [])],
  ...o,
})

const scenarios = []
const scenario = (name, check) => scenarios.push({ name, check })

// ── interpreting the record ─────────────────────────────────────────────────
scenario('a truncated review preview is unknown, not clean', () => {
  const cut = { label: 'review:security:1', resultPreview: '{"lens":"security","notes":"looked at pricing and the auth middleware and' }
  assert.equal(headline(cut), null)
  assert.equal(headline({ label: 'review:security:1', resultPreview: '{"findings": [], "notes": "x"}' }), 'review found nothing')
  assert.equal(headline({ label: 'refactor:1', resultPreview: '{"changedFiles":["a.py"],"notes":"long' }), null)
  assert.equal(headline({ label: 'refactor:1', resultPreview: '{"applied":[]}' }), 'refactor: nothing worth changing')
  assert.equal(headline({ label: 'check-criteria', resultPreview: '{"iss' }), null)
})

scenario('an empty field never borrows the next field’s content', () => {
  const p = '{"decision":"stop","rationale":"r","mustFix":[],"polish":[],"conflicts":[],"deferred":[{"finding":"cache key misses x","why":"later"}]}'
  assert.equal(headline({ label: 'iterate:1', resultPreview: p }), 'decided to stop')
  assert.equal(headline({ label: 'implement:1', resultPreview: '{"status":"done","changedFiles":"n/a","punted":["a.py"]}' }), null)
  const real = '{"decision":"stop","conflicts":[{"finding":"plan says keep the old API"}]}'
  assert.equal(headline({ label: 'iterate:1', resultPreview: real }), 'PLAN CONFLICT — plan says keep the old API')
})

scenario('raw tool summaries never enter the model', () => {
  const m = summarize(run({ agents: [agent({ label: 'implement:1', lastToolName: 'Bash', lastToolSummary: 'cat secrets.env' })] }), T0)
  assert.ok(!JSON.stringify(m).includes('secrets.env'))
})

scenario('one refresh becomes one view: none, unavailable, or the selected run', () => {
  assert.equal(viewFor({ found: { dir: null, reason: 'session identity unavailable' }, now: T0 }).reason, 'session identity unavailable')
  assert.equal(viewFor({ found: { dir: '/d' }, records: [], problems: ['wf_a.json unreadable or partially written'], now: T0 }).kind, 'unavailable')
  assert.equal(viewFor({ found: { dir: '/d' }, records: [], problems: [], now: T0 }).kind, 'none')
  const v = viewFor({ found: { dir: '/d' }, records: [{ ...run(), stale: true }], problems: ['x'], now: T0 })
  assert.equal(v.kind, 'run')
  assert.equal(v.stale, true)
  assert.equal(v.problem, 'x')
})

scenario('retried agents are still recognized', () => {
  assert.equal(headline({ label: 'verify:1.0 (retry 2)', resultPreview: '{"passed":true}' }), 'verification passed')
})

scenario('a killed run shows nobody live and freezes its time', () => {
  const d = run({ status: 'killed', durationMs: 61_000, agents: [agent({ label: 'implement:1', agentId: 'e1' })] })
  const m = summarize(d, T0 + 3_600_000)
  assert.equal(m.live.length, 0)
  assert.equal(m.elapsed.ms, 61_000)
  assert.equal(m.lifecycle.text, 'stopped (killed)')
  assert.deepEqual(m.next, [])
})

scenario('process status and outcome stay separate', () => {
  assert.equal(lifecycle({ status: 'completed', result: { outcome: 'awaiting-plan-approval' } }).text, 'plan ready — waiting for your approval')
  assert.equal(lifecycle({ status: 'completed', result: { outcome: 'needs-attention' } }).text, 'finished — needs your attention')
  assert.equal(lifecycle({ status: 'completed', result: { outcome: 'awaiting-design-approval' } }).text, 'design contract ready — waiting for your approval')
  assert.equal(lifecycle({ status: 'completed', result: { outcome: 'not-proven' } }).text, 'finished — tests pass, the running feature was not checked')
  assert.equal(lifecycle({ status: 'completed', result: null }).text, 'finished — outcome not recorded')
  assert.equal(lifecycle({ status: 'failed' }).terminal, true)
  assert.equal(lifecycle({ status: 'running' }).terminal, false)
})

scenario('missing timestamps are unknown, not zero', () => {
  assert.equal(runElapsed({ status: 'running' }, T0).ms, null)
  assert.equal(runElapsed({ status: 'completed' }, T0).ms, null)
  const m = summarize(run({ agents: [agent({ label: 'implement:1', startedAt: undefined })] }), T0)
  assert.equal(m.live[0].elapsedMs, null)
})

scenario('possible next stages, conditional ones marked, no percent', () => {
  const planning = summarize(run({ agents: [agent({ label: 'plan', phaseTitle: 'Plan' })] }), T0)
  assert.deepEqual(planning.next, ['your approval'])
  const building = summarize(run({ agents: [agent({ label: 'implement:1', phaseTitle: 'Implement' })] }), T0)
  assert.deepEqual(building.next, ['Refactor', 'Verify ∥ Review', 'Iterate', 'another round (only if blocking findings)', 'Polish (if needed)'])
  assert.deepEqual(nextStages({ status: 'completed', result: { outcome: 'awaiting-plan-approval' } }, 'Plan')[0], 'your approval')
  assert.deepEqual(nextStages({ status: 'completed', result: { outcome: 'awaiting-design-approval' } }, 'Plan'), ['your approval', 'Plan', 'your approval'])
  const text = JSON.stringify(building)
  assert.ok(!/%|percent|eta\b/i.test(text.replace(/"next":\[[^\]]*\]/, '')))
})

scenario('a running run beats a newer finished one; an explicit id wins; runs link only by run dir', () => {
  const a = run({ runId: 'old-running', startTime: T0 - 900_000 })
  const b = run({ runId: 'new-done', status: 'completed', startTime: T0 - 10_000 })
  const other = { ...run({ runId: 'x' }), workflowName: 'something-else', startTime: T0 }
  assert.equal(selectRun([b, a, other]).runId, 'old-running')
  assert.equal(selectRun([b, a], { runId: 'new-done' }).runId, 'new-done')
  const plan = run({ runId: 'plan', status: 'completed', result: { outcome: 'awaiting-plan-approval' } })
  const elsewhere = run({ runId: 'near-in-time', args: { runDir: '/runs/other' } })
  assert.deepEqual(relatedRuns([a, plan, elsewhere], a).map((r) => r.runId), ['plan'])
})

// ── reading this session only ───────────────────────────────────────────────
function memoryFs(files, { failList = false } = {}) {
  const reads = []
  const exists = []
  const list = async (dir) => {
    if (failList) throw new Error('EACCES')
    const out = new Map()
    for (const [p, f] of Object.entries(files)) {
      if (!p.startsWith(`${dir}/`)) continue
      const [name, ...rest] = p.slice(dir.length + 1).split('/')
      out.set(name, rest.length ? { name, kind: 'dir', size: 0, mtimeMs: 0 } : { name, kind: 'file', size: f.size ?? f.text.length, mtimeMs: f.mtimeMs ?? 1 })
    }
    if (!out.size && !Object.keys(files).some((p) => p.startsWith(`${dir}/`))) throw new Error('ENOENT')
    return [...out.values()]
  }
  return {
    reads, exists,
    fsx: {
      list,
      exists: async (p) => { exists.push(p); return Object.keys(files).some((k) => k === p || k.startsWith(`${p}/`)) },
      read: async (p) => { reads.push(p); if (!files[p]) throw new Error('ENOENT'); return files[p].text },
    },
  }
}
const P = '/home/dev/.claude/projects'
const MINE = '11111111-2222-3333-4444-555555555555'
const THEIRS = '99999999-8888-7777-6666-555555555555'

scenario('the project directory is named the way Claude names it', () => {
  assert.equal(projectSlug('/home/k/src/masterclaude.feat-x'), '-home-k-src-masterclaude-feat-x')
})

scenario('concurrent sessions in one project and across projects: only this one is found and read', async () => {
  const files = {
    [`${P}/-work-app/${THEIRS}/workflows/wf_t.json`]: { text: JSON.stringify(run({ runId: 'theirs' })) },
    [`${P}/-work-other/${THEIRS}/workflows/wf_u.json`]: { text: JSON.stringify(run({ runId: 'theirs-2' })) },
    [`${P}/-work-moved/${MINE}/workflows/wf_m.json`]: { text: JSON.stringify(run({ runId: 'mine' })) },
  }
  const w = memoryFs(files)
  // The session moved (its cwd no longer names its project directory), so the bounded scan runs.
  const found = await locateSessionDir(w.fsx, { projectsDir: P, sessionId: MINE, candidates: ['/work/app'] })
  assert.equal(found.dir, `${P}/-work-moved/${MINE}`)
  assert.ok(w.exists.every((p) => p.endsWith(`/${MINE}`)), 'only asks for a directory named by this session')
  const { records } = await readSessionRuns(w.fsx, found.dir)
  assert.deepEqual(records.map((r) => r.runId), ['mine'])
  assert.ok(w.reads.every((p) => p.includes(`/${MINE}/`)))
})

scenario('with the transcript path, the session directory is exact and nothing is searched', async () => {
  const w = memoryFs({
    [`${P}/-work-app/${THEIRS}/workflows/wf_t.json`]: { text: '{}' },
    [`${P}/-old-place/${MINE}/workflows/wf_m.json`]: { text: '{}' },
  })
  const found = await locateSessionDir(w.fsx, { projectsDir: P, sessionId: MINE, transcriptPath: `${P}/-old-place/${MINE}.jsonl`, candidates: ['/work/app'] })
  assert.equal(found.dir, `${P}/-old-place/${MINE}`)
  assert.deepEqual(w.exists, [`${P}/-old-place/${MINE}`])
  const notYet = await locateSessionDir(w.fsx, { projectsDir: P, sessionId: MINE, transcriptPath: `${P}/-new/${MINE}.jsonl` })
  assert.equal(notYet.dir, null)
  assert.equal(w.exists.length, 2, 'no scan when the transcript says where the session lives')
  // Another session's transcript path is never trusted for this session.
  const wrong = await locateSessionDir(w.fsx, { projectsDir: P, sessionId: MINE, transcriptPath: `${P}/-work-app/${THEIRS}.jsonl`, scan: false })
  assert.equal(wrong.dir, null)
})

scenario('no session identity, or no projects directory: an honest reason, no reads', async () => {
  const w = memoryFs({})
  assert.equal((await locateSessionDir(w.fsx, { projectsDir: P, sessionId: undefined })).reason, 'session identity unavailable')
  assert.equal((await locateSessionDir(w.fsx, { projectsDir: P, sessionId: '../../etc' })).reason, 'session identity unavailable')
  assert.equal((await locateSessionDir(w.fsx, { projectsDir: null, sessionId: MINE })).reason, 'Claude config directory unknown')
  assert.equal(w.reads.length, 0)
})

scenario('a half-written record keeps the last good read with its original time; a vanished one goes', async () => {
  const dir = `${P}/-w/${MINE}`
  const file = `${dir}/workflows/wf_a.json`
  const files = { [file]: { text: JSON.stringify(run({ runId: 'a' })), mtimeMs: 10 } }
  const w = memoryFs(files)
  const cache = new Map()
  const first = await readSessionRuns(w.fsx, dir, { cache })
  assert.equal(first.records[0].sourceMtimeMs, 10)
  files[file] = { text: '{"workflowName":"masterdevs-feature-lo', mtimeMs: 11 }
  const torn = await readSessionRuns(w.fsx, dir, { cache })
  assert.equal(torn.records[0].stale, true)
  assert.equal(torn.records[0].sourceMtimeMs, 10)
  assert.match(torn.problems[0], /partially written/)
  delete files[file]
  files[`${dir}/workflows/wf_b.json`] = { text: JSON.stringify(run({ runId: 'b' })) }
  const after = await readSessionRuns(w.fsx, dir, { cache })
  assert.deepEqual(after.records.map((r) => r.runId), ['b'])
  assert.ok(!cache.has('wf_a.json'))
})

scenario('oversized, malformed and unreadable sources are reported, not thrown', async () => {
  const dir = `${P}/-w/${MINE}`
  const w = memoryFs({
    [`${dir}/workflows/wf_big.json`]: { text: '{}', size: 50_000_000 },
    [`${dir}/workflows/wf_bad.json`]: { text: '[1,2' },
    [`${dir}/workflows/notes.txt`]: { text: 'x' },
  })
  const out = await readSessionRuns(w.fsx, dir)
  assert.equal(out.records.length, 0)
  assert.equal(out.problems.length, 2)
  assert.ok(!w.reads.some((p) => p.endsWith('wf_big.json')), 'never reads a file over the cap')
  const denied = await readSessionRuns(memoryFs({ [`${dir}/workflows/wf_a.json`]: { text: '{}' } }, { failList: true }).fsx, dir)
  assert.deepEqual(denied, { records: [], problems: ['workflow records unreadable'] })
  const nothingYet = await readSessionRuns(memoryFs({}, { failList: true }).fsx, dir)
  assert.deepEqual(nothingYet, { records: [], problems: [] })
})

// While a run is going Claude keeps only a journal; the full record appears when it ends.
const journal = (...events) => events.map((e) => JSON.stringify(e)).join('\n') + '\n'
const LIVE = journal(
  { type: 'launched' },
  { type: 'started', key: 'k1', agentId: 'a1', label: 'research', phase: 'Research' },
  { type: 'result', key: 'k1', agentId: 'a1', result: { requirements: 'Ctrl+D opens a dialog' } },
  { type: 'started', key: 'k2', agentId: 'a2', label: 'plan', phase: 'Plan' },
  { type: 'started', key: 'k3', agentId: 'a3', label: 'check-criteria', phase: 'Plan' },
  { type: 'result', key: 'k3', agentId: 'a3', result: { issues: [] } },
)
const liveFiles = (dir, extra = {}) => ({
  [`${dir}/subagents/workflows/wf_live-1/journal.jsonl`]: { text: LIVE, mtimeMs: T0 - 1_000 },
  [`${dir}/subagents/workflows/wf_live-1/agent-a1.meta.json`]: { text: '{}', mtimeMs: T0 - 120_000 },
  [`${dir}/subagents/workflows/wf_live-1/agent-a1.jsonl`]: { text: '', mtimeMs: T0 - 60_000 },
  [`${dir}/subagents/workflows/wf_live-1/agent-a2.meta.json`]: { text: '{}', mtimeMs: T0 - 59_000 },
  [`${dir}/subagents/workflows/wf_live-1/agent-a2.jsonl`]: { text: '', mtimeMs: T0 - 2_000 },
  [`${dir}/subagents/workflows/wf_live-1/agent-a3.meta.json`]: { text: '{}', mtimeMs: T0 - 59_000 },
  [`${dir}/subagents/workflows/wf_live-1/agent-a3.jsonl`]: { text: '', mtimeMs: T0 - 30_000 },
  ...extra,
})

scenario('a run still going is read from its journal, with times from its files', async () => {
  const dir = `${P}/-w/${MINE}`
  const w = memoryFs(liveFiles(dir))
  const { records, problems } = await readSessionRuns(w.fsx, dir)
  assert.deepEqual(problems, [])
  assert.equal(records.length, 1)
  const m = summarize(records[0], T0)
  assert.equal(m.lifecycle.status, 'running')
  assert.equal(m.phase, 'Plan')
  assert.deepEqual(m.live.map((a) => [a.label, a.elapsedMs]), [['plan', 59_000]])
  assert.equal(m.elapsed.ms, 120_000)
  assert.equal(m.sourceAgeMs, 2_000)
  assert.equal(m.lastFinished.headline, 'success criteria check out')
  assert.equal(m.lastFinished.elapsedMs, 29_000)
})

scenario('once the run ends, its final record replaces the journal', async () => {
  const dir = `${P}/-w/${MINE}`
  const w = memoryFs(liveFiles(dir, {
    [`${dir}/workflows/wf_live-1.json`]: { text: JSON.stringify(run({ runId: 'wf_live-1', status: 'failed', durationMs: 56_000 })), mtimeMs: T0 },
  }))
  const { records } = await readSessionRuns(w.fsx, dir)
  assert.equal(records.length, 1)
  assert.equal(records[0].status, 'failed')
})

scenario('a resumed run is live again: a journal newer than its final record wins, timed from the resume', async () => {
  const dir = `${P}/-w/${MINE}`
  // The first attempt failed and was recorded at T0 - 300s; the resume started agent a9 at T0 - 40s.
  const resumed = LIVE + journal({ type: 'failed', key: 'k2', agentId: 'a2' },
    { type: 'started', key: 'k2', agentId: 'a9', label: 'plan (retry 1)', phase: 'Plan' })
  const files = liveFiles(dir, {
    [`${dir}/workflows/wf_live-1.json`]: { text: JSON.stringify(run({ runId: 'wf_live-1', status: 'failed', durationMs: 56_000 })), mtimeMs: T0 - 300_000 },
    [`${dir}/subagents/workflows/wf_live-1/journal.jsonl`]: { text: resumed, mtimeMs: T0 - 1_000 },
    [`${dir}/subagents/workflows/wf_live-1/agent-a1.meta.json`]: { text: '{}', mtimeMs: T0 - 500_000 },
    [`${dir}/subagents/workflows/wf_live-1/agent-a1.jsonl`]: { text: '', mtimeMs: T0 - 450_000 },
    [`${dir}/subagents/workflows/wf_live-1/agent-a3.meta.json`]: { text: '{}', mtimeMs: T0 - 400_000 },
    [`${dir}/subagents/workflows/wf_live-1/agent-a3.jsonl`]: { text: '', mtimeMs: T0 - 380_000 },
    [`${dir}/subagents/workflows/wf_live-1/agent-a2.meta.json`]: { text: '{}', mtimeMs: T0 - 400_000 },
    [`${dir}/subagents/workflows/wf_live-1/agent-a2.jsonl`]: { text: '', mtimeMs: T0 - 350_000 },
    [`${dir}/subagents/workflows/wf_live-1/agent-a9.meta.json`]: { text: '{}', mtimeMs: T0 - 40_000 },
    [`${dir}/subagents/workflows/wf_live-1/agent-a9.jsonl`]: { text: '', mtimeMs: T0 - 1_000 },
  })
  const { records } = await readSessionRuns(memoryFs(files).fsx, dir)
  assert.equal(records.length, 1, 'the old final record must not show beside the live run')
  const m = summarize(records[0], T0)
  assert.equal(m.lifecycle.status, 'running')
  assert.equal(records[0].inferred, false, 'its recorded name already made it a masterdevs run')
  assert.deepEqual(m.live.map((a) => a.label), ['plan'])
  assert.equal(m.live[0].retry, true)
  assert.equal(m.elapsed.ms, 40_000, 'time counts from the resume, not the first attempt')
  assert.equal(m.resumedAfter, T0 - 300_000)
})

scenario('a journal is only a masterdevs run when launched as one, or when it starts like one', () => {
  const files = new Map()
  const other = journal({ type: 'started', key: 'k', agentId: 'x', label: 'scan-repo', phase: 'Scan' })
  assert.equal(journalRecord('wf_x', other, files), null)
  assert.equal(journalRecord('wf_x', other, files, { known: true }).inferred, false)
  assert.equal(journalRecord('wf_x', LIVE, files).inferred, true)
  // A run that resumes at the plan: `plan` alone is a label any workflow might use.
  const planOnly = journal({ type: 'started', key: 'k', agentId: 'x', label: 'plan', phase: 'Plan' })
  assert.equal(journalRecord('wf_x', planOnly, files), null)
  const planResume = planOnly + journal({ type: 'started', key: 'k2', agentId: 'y', label: 'check-criteria', phase: 'Plan' })
  assert.equal(journalRecord('wf_x', planResume, files).inferred, true)
  for (const label of ['load-requirements', 'design:revised', 'prepare-live-check']) {
    const first = journal({ type: 'started', key: 'k', agentId: 'x', label, phase: 'Plan' })
    assert.equal(journalRecord('wf_x', first, files).inferred, true, `${label} starts a masterdevs run`)
  }
})

scenario('the new agents carry a role the pane can name', () => {
  assert.equal(roleOf('design'), 'ARCHITECT')
  assert.equal(roleOf('design:revised (retry 1)'), 'ARCHITECT')
  assert.equal(roleOf('check-contract'), 'CONTRACT CHECK')
  assert.equal(roleOf('prepare-live-check'), 'LIVE CHECK SETUP')
  assert.equal(roleOf('commit'), 'COMMIT')
})

scenario('a build that was not proven live still teaches the ETA how long a build takes', () => {
  const built = (outcome) => runSpans(run({ runId: 'wf_b', status: 'completed', durationMs: 600_000, result: { outcome },
    workflowProgress: [{ type: 'agent', agentId: 'i', label: 'implement:1', phaseTitle: 'Implement', state: 'done', startedAt: T0 }] }))
  assert.ok(built('passed'), 'the fixture must be a usable build run')
  assert.ok(built('not-proven'), 'not proven is still a build that ran to its end')
  assert.equal(built('blocked'), null)
})

scenario('a journal line still being written is skipped, not misread', () => {
  const r = journalRecord('wf_x', LIVE + '{"type":"result","key":"k2","agentId":"a2","res', new Map())
  assert.equal(r.workflowProgress.find((a) => a.agentId === 'a2').state, 'progress')
  const failed = journalRecord('wf_x', LIVE + journal({ type: 'failed', key: 'k2', agentId: 'a2' }), new Map())
  assert.equal(failed.workflowProgress.find((a) => a.agentId === 'a2').state, 'error')
})

scenario('only what the model needs is kept between polls', async () => {
  const dir = `${P}/-w/${MINE}`
  const w = memoryFs({ [`${dir}/workflows/wf_a.json`]: { text: JSON.stringify({ ...run(), script: 'S'.repeat(5000), args: { brief: 'B'.repeat(5000), runDir: '/r' } }) } })
  const { records } = await readSessionRuns(w.fsx, dir)
  assert.ok(JSON.stringify(records).length < 2000)
  assert.equal(records[0].args.runDir, '/r')
})

// ── drawing ─────────────────────────────────────────────────────────────────
const live3 = run({ agents: [
  agent({ index: 1, label: 'verify:1.0', phaseTitle: 'Verify', agentId: 'v' }),
  agent({ index: 2, label: 'review:reviewer:1', phaseTitle: 'Review', agentId: 'r' }),
  agent({ index: 3, label: `review:${'x'.repeat(200)}:1 (retry 1)`, phaseTitle: 'Review', agentId: 'r2' }),
] })
const view3 = (progress = {}) => ({ view: { kind: 'run', model: summarize(live3, T0) }, progress })
const marks3 = { v: { kind: 'step', step: 2, of: 4, title: 'Run the criteria checks' }, r: { kind: 'fix', step: 1, of: 3, title: 'Close the dialog on Escape' } }
const sectionOf = (lines, at) => {
  const body = []
  for (let i = at + 1; i < lines.length && lines[i].tone !== 'header' && lines[i].text !== '' && !/^\+\d/.test(lines[i].text); i++) body.push(lines[i])
  return body
}

scenario('every pane line fits the width; a section is one header plus at most its step marker', () => {
  for (const width of [20, 48, 80, 160]) {
    const lines = paneLines({ ...view3(marks3), width, rows: 60 })
    for (const l of lines) assert.ok(l.text.length <= width, `${width}: ${l.text}`)
    const headers = lines.map((l, i) => [l, i]).filter(([l]) => l.tone === 'header')
    assert.equal(headers.length, 3, `${width}: one header per live agent`)
    assert.ok(headers[0][0].text.startsWith('VERIFIER'), headers[0][0].text)
    assert.deepEqual(headers.map(([, i]) => sectionOf(lines, i).length), [1, 1, 0])
  }
})

scenario('several live agents each get a header and marker; a short pane counts the rest, without padding', () => {
  const wide = paneLines({ ...view3(marks3), width: 80, rows: 60 }).map((l) => l.text)
  const v = wide.findIndex((l) => l.startsWith('VERIFIER · verify:1.0'))
  const r = wide.findIndex((l) => l.startsWith('REVIEWER · review:reviewer:1'))
  assert.equal(wide[v + 1], '  Step 2 of 4 · Run the criteria checks')
  assert.equal(wide[r + 1], '  Fix 1 of 3 · Close the dialog on Escape')
  assert.ok(wide[v].endsWith(' 1m 00s') && !wide[v].includes('ELAPSED'), wide[v])
  assert.equal(wide.filter((l) => l.startsWith('REVIEWER · review:xxx')).length, 1, 'an agent with no marker is its header alone')
  assert.ok(!wide.some((l) => /more agent/.test(l)), 'all three fit: nothing counted')
  // Headline and next take 2 rows, one blank row separates the agents, and a row is kept for the
  // count while more remain. The three sections take 5 rows, so 8 rows hold everything.
  const at = (rows) => paneLines({ ...view3(marks3), width: 80, rows })
  const headers = (lines) => lines.filter((l) => l.tone === 'header').length
  assert.equal(at(8).length, 8)
  assert.equal(headers(at(8)), 3)
  assert.equal(headers(at(7)), 1)
  assert.equal(at(7)[at(7).length - 1].text, '+2 more agent(s) running — enlarge the pane to see them')
  // Not even one whole section fits: its header alone, then the count.
  assert.deepEqual(at(5).slice(3).map((l) => l.tone), ['header', 'dim'])
  assert.match(at(5)[4].text, /^\+2 more agent\(s\) running/)
  assert.equal(headers(at(4)), 0)
  assert.match(at(4)[3].text, /^\+3 more agent\(s\) running/)
  // The pane never draws past its rows (the two lines above the agents are always drawn).
  for (let rows = 1; rows <= 12; rows++) assert.ok(at(rows).length <= Math.max(2, rows), `${rows} rows: drew ${at(rows).length}`)
  assert.ok(at(3).every((l) => l.text !== ''), 'no blank row with nothing under it')
})

scenario('each fact is said once: no product name, no "running", no line for a single agent', () => {
  const d = run({ startTime: T0 - 66_000, agents: [agent({ label: 'research', phaseTitle: 'Research', agentId: 'ref', startedAt: T0 - 66_000 })] })
  const view = viewFor({ found: { dir: '/s' }, records: [d], now: T0 })
  const lines = paneLines({ view, width: 80 })
  assert.equal(lines[0].text, 'Research · 1m 06s')
  assert.ok(lines[1].text.startsWith('next: '), lines[1].text)
  assert.equal(lines.length, 2)
  const text = lines.map((l) => l.text).join('\n')
  for (const gone of ['MasterDevs', 'running', 'RESEARCHER', 'ELAPSED', 'last progress', 'no progress recorded']) {
    assert.ok(!text.includes(gone), `draws "${gone}"`)
  }
  assert.equal(text.match(/1m 06s/g).length, 1)
  // A retry is news, so the headline says it.
  const again = run({ agents: [agent({ label: 'implement:1 (retry 1)', phaseTitle: 'Implement', agentId: 'eng' })] })
  assert.equal(paneLines({ view: viewFor({ found: { dir: '/s' }, records: [again], now: T0 }), width: 80 })[0].text, 'Implement · retry · 10m 00s')
  // A run that ended says how; one that could not be found says so without the product name.
  const over = { ...d, status: 'completed', durationMs: 66_000, result: { outcome: 'awaiting-plan-approval' } }
  const ended = paneLines({ view: viewFor({ found: { dir: '/s' }, records: [over], now: T0 }), width: 120 })
  assert.match(ended[0].text, /plan ready — waiting for your approval · 1m 06s$/)
  assert.ok(!ended.some((l) => l.tone === 'header'))
  assert.equal(paneLines({ view: { kind: 'starting' }, width: 80 })[0].text, 'looking for this session’s run…')
  assert.equal(paneLines({ view: { kind: 'none' }, width: 80 })[0].text, 'no run in this session')
  assert.equal(paneLines({ view: { kind: 'unavailable' }, width: 80 })[0].text, 'status unavailable')
})

scenario('no tool-call activity is ever drawn: no captions, times, "(sampled)" or placeholder', () => {
  const d = run({ agents: [agent({ label: 'implement:1', phaseTitle: 'Implement', agentId: 'eng', lastToolName: 'Bash', lastToolSummary: 'cat secrets.env', toolCalls: 7 })] })
  for (const width of [30, 80, 200]) {
    // Stray history from an older version of the pane may still sit in the host's state: ignored.
    const old = { eng: [{ id: 'c1', seq: 1, at: T0, text: 'Read oil_pricing.py', state: 'done' }] }
    const lines = paneLines({ view: viewFor({ found: { dir: '/s' }, records: [d], now: T0 }), tails: old, samples: old, width, rows: 60 })
    const text = lines.map((l) => l.text).join('\n')
    for (const gone of ['no activity observed yet', '(sampled)', 'Read oil_pricing.py', 'Running commands', 'secrets.env']) {
      assert.ok(!text.includes(gone), `${width}: draws "${gone}"`)
    }
    assert.ok(!/\d{1,2}:\d{2}:\d{2}/.test(text), `${width}: draws a time stamp`)
    assert.ok(!lines.some((l) => l.tone === 'header'), 'one live agent gets no line of its own')
    assert.equal(lines[0].text, 'Implement · 10m 00s')
  }
})

scenario('roles follow the agent that acted: a reviewer is never headed as an engineer', () => {
  const m = summarize(live3, T0)
  assert.deepEqual(m.live.map((a) => a.role), ['VERIFIER', 'REVIEWER', 'REVIEWER'])
  assert.equal(m.live[2].retry, true)
})

scenario('a quiet agent is "no recorded progress", not "stalled"; source age ignores redraws', () => {
  const d = run({ agents: [agent({ label: 'verify:1.0', phaseTitle: 'Verify', lastProgressAt: T0 - 15 * 60_000 })] })
  const lines = paneLines({ view: { kind: 'run', model: summarize(d, T0) }, width: 120, rows: 30 })
  const facts = lines[1].text
  assert.match(facts, /no recorded progress for 15m — may still be working/)
  assert.ok(!/stall|stuck/i.test(facts))
})

scenario('CLI and pane agree on the same record; the pane no longer repeats the last finished agent', () => {
  const d = run({ agents: [
    agent({ index: 1, label: 'review:reviewer:1', state: 'done', durationMs: 5000,
      resultPreview: '{"findings":[{"severity":"high","file":"src/pricing.py","line":900,"summary":"Totals double count"}]}' }),
    agent({ index: 2, label: 'iterate:1', phaseTitle: 'Iterate', agentId: 'i', lastToolName: 'Read', toolCalls: 3 }),
  ] })
  const cli = statusLines(d, T0, '2:47 PM').join('\n')
  const pane = paneLines({ view: { kind: 'run', model: summarize(d, T0) }, width: 200, rows: 30 }).map((l) => l.text).join('\n')
  const said = 'review:reviewer:1 → review — high in pricing.py:900: Totals double count'
  assert.ok(cli.includes(said), cli)
  assert.ok(!pane.includes('review:reviewer:1'), pane)
  assert.ok(!pane.includes('high in pricing.py'), pane)
  assert.ok(cli.includes('Iterate') && pane.includes('Iterate'))
  assert.ok(cli.includes('10m total'))
})

// ── ETA ─────────────────────────────────────────────────────────────────────
const MIN = 60_000
const hhmm = (ms) => { const d = new Date(ms); return `${d.getUTCHours()}:${String(d.getUTCMinutes()).padStart(2, '0')}` }
const pastBuild = (runId, minutesAfterImplement, extra = {}) => ({ runId, kind: 'build', end: T0 - 86_400_000 + minutesAfterImplement * MIN,
  phases: { Implement: T0 - 86_400_000 }, ...extra })
const building = (o = {}) => run({ agents: [agent({ label: 'implement:1', phaseTitle: 'Implement', startedAt: T0 - 10 * MIN })], ...o })

scenario('ETA: a range from past runs that reached the same phase, measured from when this run reached it', () => {
  const h = [pastBuild('a', 20), pastBuild('b', 30), pastBuild('c', 40), pastBuild('d', 60), pastBuild('e', 90)]
  const e = estimate(h, building(), T0)
  assert.equal(e.n, 5)
  assert.equal(e.at, T0 - 10 * MIN + 40 * MIN) // median
  assert.equal(e.lo, T0 - 10 * MIN + 30 * MIN)
  assert.equal(e.hi, T0 - 10 * MIN + 60 * MIN)
  assert.equal(etaText(e, T0, hhmm), `ETA ~${hhmm(e.at)} (${hhmm(e.lo)}–${hhmm(e.hi)}, from 5 past runs)`)
})

scenario('ETA: none below three runs, none from the other kind, none for a finished run', () => {
  assert.equal(estimate([pastBuild('a', 20), pastBuild('b', 30)], building(), T0).at, null)
  assert.match(etaText(estimate([pastBuild('a', 20)], building(), T0), T0, hhmm), /ETA unknown — needs 3 timed past runs, has 1/)
  const plans = ['a', 'b', 'c'].map((id) => pastBuild(id, 30, { kind: 'plan' }))
  assert.equal(estimate(plans, building(), T0).n, 0)
  assert.equal(estimate([pastBuild('a', 20), pastBuild('b', 30), pastBuild('c', 40)], building({ status: 'completed' }), T0), null)
})

scenario('ETA: past the usual finish says so instead of inventing a time; a passed median falls back to the range end', () => {
  const h = [pastBuild('a', 20), pastBuild('b', 30), pastBuild('c', 40)]
  const late = estimate(h, building(), T0 + 60 * MIN)
  assert.equal(late.overdue, true)
  assert.match(etaText(late, T0 + 60 * MIN, hhmm), /^running past the usual finish \(most past runs done by /)
  const between = estimate(h, building(), T0 + 25 * MIN) // median passed, upper end not yet
  assert.match(etaText(between, T0 + 25 * MIN, hhmm), new RegExp(`^ETA by ${hhmm(between.hi)} `))
})

scenario('ETA: the planning call says "plan ready", and is estimated only from planning runs', () => {
  const plans = [10, 20, 30].map((m, i) => ({ runId: `p${i}`, kind: 'plan', end: T0 + m * MIN, phases: { Research: T0 } }))
  const d = run({ agents: [agent({ label: 'research', phaseTitle: 'Research', startedAt: T0 - MIN })] })
  assert.match(etaText(estimate(plans, d, T0), T0, hhmm), /^plan ready ~/)
})

scenario('a run recorded before the first step was renamed reads as Research, and its saved times still give an estimate', () => {
  const old = run({ startTime: T0 - 66_000, agents: [agent({ label: 'refine', phaseTitle: 'Refine', agentId: 'ref', startedAt: T0 - 66_000 })] })
  assert.equal(paneLines({ view: viewFor({ found: { dir: '/s' }, records: [old], now: T0 }), width: 80 })[0].text, 'Research · 1m 06s')
  assert.equal(kindOf(old), 'plan')
  // The history was saved under the old phase name; a run under the new name is estimated from it.
  const saved = [10, 20, 30].map((m, i) => ({ runId: `p${i}`, kind: 'plan', end: T0 + m * MIN, phases: { Refine: T0 } }))
  const now = run({ agents: [agent({ label: 'research', phaseTitle: 'Research', startedAt: T0 - MIN })] })
  assert.match(etaText(estimate(saved, now, T0), T0, hhmm), /^plan ready ~/)
  assert.match(etaText(estimate(saved, old, T0), T0, hhmm), /^plan ready ~/)
})

scenario('ETA history: timing only, normal finishes only, newest kept, one entry per run', () => {
  const done = (o) => run({ status: 'completed', durationMs: 50 * MIN, result: { outcome: 'passed' },
    agents: [agent({ label: 'implement:1', phaseTitle: 'Implement', state: 'done', resultPreview: 'secret result' })], ...o })
  const s = runSpans(done())
  assert.deepEqual(Object.keys(s).sort(), ['end', 'kind', 'phases', 'runId'])
  assert.ok(!JSON.stringify(s).includes('secret'))
  assert.equal(s.end, T0 - 600_000 + 50 * MIN)
  assert.equal(runSpans(done({ status: 'killed' })), null)
  assert.equal(runSpans(done({ result: { outcome: 'needs-clarification' } })), null, 'a run that stopped early would pull the estimate short')
  assert.equal(runSpans(done({ result: { outcome: 'error' } })), null)
  assert.equal(runSpans(run()), null, 'a live run has no finish to learn from')
  const many = Array.from({ length: MAX_RUNS + 5 }, (_, i) => pastBuild(`r${i}`, i))
  const kept = addRuns([pastBuild(`r${MAX_RUNS + 4}`, 0)], many)
  assert.equal(kept.length, MAX_RUNS)
  assert.equal(kept.filter((r) => r.runId === `r${MAX_RUNS + 4}`).length, 1)
  assert.equal(kept[0].runId, `r${MAX_RUNS + 4}`, 'the newer reading of a run replaces the older')
})

scenario('ETA seeding scan: newest records first, bounded reads, skips what it already has and oversized files', async () => {
  const files = new Map()
  const rec = (runId, end) => JSON.stringify(run({ runId, status: 'completed', startTime: end - 30 * MIN, durationMs: 30 * MIN,
    result: { outcome: 'passed' }, agents: [agent({ label: 'implement:1', phaseTitle: 'Implement', state: 'done', startedAt: end - 30 * MIN })] }))
  for (let i = 0; i < 6; i++) files.set(`/p/proj${i % 2}/s${i}/workflows/wf_r${i}.json`, { text: rec(`wf_r${i}`, T0 + i), mtimeMs: i })
  files.set('/p/proj0/big/workflows/wf_big.json', { text: 'x'.repeat(100_000), mtimeMs: 99 })
  const reads = []
  const fsx = {
    list: async (dir) => {
      const out = new Map()
      for (const [p, f] of files) {
        if (!p.startsWith(`${dir}/`)) continue
        const [name, ...rest] = p.slice(dir.length + 1).split('/')
        out.set(name, rest.length ? { name, kind: 'dir' } : { name, kind: 'file', size: f.text.length, mtimeMs: f.mtimeMs })
      }
      if (!out.size) throw new Error('ENOENT')
      return [...out.values()]
    },
    read: async (p) => { reads.push(p); return files.get(p).text },
  }
  const got = await scanPastRuns(fsx, '/p', { skip: new Set(['wf_r5']), maxReads: 3, maxBytes: 50_000 })
  assert.deepEqual(got.map((r) => r.runId), ['wf_r4', 'wf_r3', 'wf_r2'])
  assert.ok(!reads.some((p) => p.includes('big')))
})

scenario('pane: the ETA gets its own line under the title, and none once the run is over', () => {
  const h = [pastBuild('a', 20), pastBuild('b', 30), pastBuild('c', 40)]
  const d = building()
  const view = viewFor({ found: { dir: '/s' }, records: [d], now: T0 })
  const lines = paneLines({ view: { ...view, eta: estimate(h, d, T0) }, width: 80, clock: hhmm })
  const e = estimate(h, d, T0)
  assert.equal(lines[1].text, `ETA ~${hhmm(e.at)} (${hhmm(e.lo)}–${hhmm(e.hi)}, from 3 past runs)`)
  assert.equal(lines[1].tone, 'normal')
  const over = { ...d, status: 'completed', durationMs: MIN, result: { outcome: 'passed' } }
  const ended = paneLines({ view: { ...viewFor({ found: { dir: '/s' }, records: [over], now: T0 }), eta: estimate(h, over, T0) }, width: 80, clock: hhmm })
  assert.ok(!ended.some((l) => /ETA|plan ready/.test(l.text)))
})

scenario('step markers: only the exact file and line shape count, cleaned like any other line', () => {
  const at = (content, file_path = '/runs/r1/progress/implement-1-3.txt') => progressOf('Write', { file_path, content })
  assert.deepEqual(at('Step 3 of 7: Add the shortcut listener'), { kind: 'step', step: 3, of: 7, title: 'Add the shortcut listener' })
  assert.deepEqual(at('Fix 1 of 2: Close the dialog on Escape\nextra'), { kind: 'fix', step: 1, of: 2, title: 'Close the dialog on Escape' })
  assert.equal(at('Step 3 of 7: x', '/repo/src/progress.txt'), null, 'any other file is ordinary work')
  assert.equal(at('Step 9 of 7: x'), null)
  assert.equal(at('step 3 of 7: lower case'), null)
  assert.equal(at('Working on it'), null)
  assert.equal(progressOf('Edit', { file_path: '/runs/r1/progress/implement-1-3.txt', content: 'Step 3 of 7: x' }), null)
  assert.ok(!at('Step 1 of 2: a\u202eb').title.includes('\u202e'))
})

scenario('pane: the step shows once, under the headline, and not once the run is over', () => {
  const d = run({ agents: [agent({ label: 'implement:1', phaseTitle: 'Implement', agentId: 'eng' })] })
  const progress = { eng: { kind: 'step', step: 3, of: 7, title: 'Add the shortcut listener' } }
  const lines = paneLines({ view: viewFor({ found: { dir: '/s' }, records: [d], now: T0 }), progress, width: 80 }).map((l) => l.text)
  assert.equal(lines[0], 'Implement · 10m 00s')
  assert.equal(lines[1], 'Step 3 of 7 · Add the shortcut listener')
  assert.equal(lines.join('\n').match(/3 of 7/g).length, 1)
  assert.ok(!lines.some((l) => l.includes('ENGINEER')), 'one live agent gets no line of its own')
  const over = { ...d, status: 'completed', durationMs: 60_000, result: { outcome: 'passed' } }
  const ended = paneLines({ view: viewFor({ found: { dir: '/s' }, records: [over], now: T0 }), progress, width: 80 })
  assert.ok(!ended.some((l) => l.text.includes('3 of 7')))
})

// ── runner ──────────────────────────────────────────────────────────────────
let failed = 0
for (const s of scenarios) {
  try {
    await s.check()
    console.log(`✓ ${s.name}`)
  } catch (e) {
    failed++
    console.log(`✗ ${s.name}\n    ${String(e.message).split('\n').join('\n    ')}`)
  }
}
console.log(`\n${scenarios.length - failed}/${scenarios.length} scenarios passed`)
process.exit(failed ? 1 : 0)
