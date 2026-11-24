#!/usr/bin/env node
// Model-free checks for plugins/masterdevs/scripts/run-artifacts.mjs: the pure journal readers, and the
// CLI run against synthetic run records built under the OS temp directory. No Claude session needed.
//
//   node scripts/run-artifacts-scenarios.mjs        # exit 1 on any failure

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { changesFrom, manifestFrom, parseJournal, pickArtifacts } from '../plugins/masterdevs/scripts/run-artifacts.mjs'

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'plugins', 'masterdevs', 'scripts', 'run-artifacts.mjs')
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'run-artifacts-'))

const journal = (...events) => events.map((e) => JSON.stringify(e)).join('\n') + '\n'
const started = (agentId, label, phase = 'Plan') => ({ type: 'started', agentId, label, phase })
const result = (agentId, r) => ({ type: 'result', agentId, result: r })
const failed = (agentId) => ({ type: 'failed', agentId })

const REQ = { requirements: 'Ctrl+D opens a dialog', researchNotes: 'long notes', successCriteria: [{ name: 'opens', kind: 'happy', check: 'press it' }],
  verifyMethod: { approach: 'unit', liveCheck: 'none' }, contractSurfaces: ['ui'],
  openQuestions: [{ question: 'which key?', blocksPlan: true }, { question: 'which color?', blocksPlan: false }] }
const PLAN = { summary: 'add a dialog', steps: [{ title: 'Add listener', intent: 'x', files: ['a.ts'], guidance: ['g'] }, { title: 'Add dialog', files: ['b.tsx'] }] }

let n = 0
// One fake config tree per scenario: <projects>/<project>/<session>/...
function fixture({ runId = 'wf_ab12', journalText = null, final = null, project = '-work-app', session = 'sess-0001', extraSessions = 0 } = {}) {
  const projects = path.join(ROOT, `case${++n}`, 'projects')
  for (let i = 0; i < extraSessions; i++) fs.mkdirSync(path.join(projects, '-work-other', `sess-x${i}`, 'workflows'), { recursive: true })
  const sessionDir = path.join(projects, project, session)
  const live = path.join(sessionDir, 'subagents', 'workflows', runId)
  if (journalText !== null) {
    fs.mkdirSync(live, { recursive: true })
    fs.writeFileSync(path.join(live, 'journal.jsonl'), journalText)
  }
  if (final !== null) {
    fs.mkdirSync(path.join(sessionDir, 'workflows'), { recursive: true })
    fs.writeFileSync(path.join(sessionDir, 'workflows', `${runId}.json`), JSON.stringify(final))
  }
  const runDir = path.join(ROOT, `case${n}`, 'run')
  return { projects, live, runDir, runId }
}
const cli = (...args) => {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' })
  return { code: r.status, out: r.stdout, err: r.stderr, json: r.status === 0 && r.stdout.trim() ? JSON.parse(r.stdout) : null }
}
const extract = (f) => cli(f.runId, '--run-dir', f.runDir, '--projects-dir', f.projects)
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'))

const scenarios = []
const scenario = (name, check) => scenarios.push({ name, check })

// ── pure ────────────────────────────────────────────────────────────────────
scenario('labels join to results by agentId, in start order', () => {
  const { agents } = parseJournal(journal(started('a1', 'research', 'Research'), started('a2', 'plan'), result('a2', PLAN), result('a1', REQ)))
  assert.deepEqual(agents.map((a) => [a.agentId, a.label, a.phase, a.state]), [['a1', 'research', 'Research', 'done'], ['a2', 'plan', 'Plan', 'done']])
  assert.equal(agents[1].result.summary, 'add a dialog')
})

scenario('a string result is parsed as JSON', () => {
  const { agents } = parseJournal(journal(started('a1', 'plan'), result('a1', JSON.stringify(PLAN))))
  assert.deepEqual(pickArtifacts(agents).plan, PLAN)
})

scenario('a half-written last line is skipped', () => {
  const { agents } = parseJournal(journal(started('a1', 'plan')) + '{"type":"result","agentId":"a1","res')
  assert.equal(agents[0].state, 'running')
  assert.equal(pickArtifacts(agents).plan, null)
})

scenario('plan:revised beats plan; plan (retry 1) is used when plan failed', () => {
  const revised = { ...PLAN, summary: 'revised' }
  const a = parseJournal(journal(started('a1', 'plan'), result('a1', PLAN), started('a2', 'plan:revised'), result('a2', revised))).agents
  assert.equal(pickArtifacts(a).plan.summary, 'revised')
  const retry = { ...PLAN, summary: 'retry' }
  const b = parseJournal(journal(started('a1', 'plan'), failed('a1'), started('a2', 'plan (retry 1)'), result('a2', retry))).agents
  assert.equal(pickArtifacts(b).plan.summary, 'retry')
})

scenario('a later null result does not replace an earlier success', () => {
  const a = parseJournal(journal(started('a1', 'plan'), result('a1', PLAN), started('a2', 'plan:revised'), result('a2', null))).agents
  assert.equal(pickArtifacts(a).plan.summary, 'add a dialog')
})

scenario('changesFrom keeps only contract fields', () => {
  assert.deepEqual(changesFrom({ outcome: 'passed', debug: 1, commit: null }), { outcome: 'passed', commit: null })
})

// ── CLI: extract ────────────────────────────────────────────────────────────
scenario('a plan with no steps is reported invalid and not written', () => {
  const f = fixture({ journalText: journal(started('a1', 'research', 'Research'), result('a1', REQ), started('a2', 'plan'), result('a2', { summary: 's', steps: [] })) })
  const r = extract(f)
  assert.equal(r.code, 0, r.err)
  assert.equal(r.json.invalid[0].artifact, 'plan')
  assert.match(r.json.invalid[0].reason, /steps/)
  assert.ok(!fs.existsSync(path.join(f.runDir, 'plan.json')))
  assert.ok(fs.existsSync(path.join(f.runDir, 'requirements.json')))
  assert.deepEqual(r.json.missing, ['design'])
})

scenario('a journal with only plan agents leaves an existing requirements.json byte-identical', () => {
  const f = fixture({ journalText: journal(started('a1', 'plan'), result('a1', PLAN)) })
  fs.mkdirSync(f.runDir, { recursive: true })
  const handEdited = '{ "requirements": "edited by hand",\n"successCriteria": [] }'
  fs.writeFileSync(path.join(f.runDir, 'requirements.json'), handEdited)
  const r = extract(f)
  assert.equal(r.code, 0, r.err)
  assert.equal(fs.readFileSync(path.join(f.runDir, 'requirements.json'), 'utf8'), handEdited)
  assert.deepEqual(r.json.missing, ['requirements', 'design'])
  const text = fs.readFileSync(path.join(f.runDir, 'plan.json'), 'utf8')
  assert.equal(text, JSON.stringify(PLAN, null, 2) + '\n')
})

scenario('the record of a run from before the first step was renamed still gives its requirements', () => {
  const f = fixture({ journalText: journal(started('a1', 'refine', 'Refine'), result('a1', REQ), started('a2', 'plan'), result('a2', PLAN)) })
  const r = extract(f)
  assert.equal(r.code, 0, r.err)
  assert.deepEqual(read(path.join(f.runDir, 'requirements.json')).requirements, REQ.requirements)
})

scenario('gate.json is written for awaiting-plan-approval and carries timing from file mtimes', () => {
  const gate = { outcome: 'awaiting-plan-approval', summary: 's', stepCount: 2 }
  const f = fixture({ journalText: journal(started('a1', 'research', 'Research'), result('a1', REQ), started('a2', 'plan'), result('a2', PLAN)), final: { result: gate } })
  const t0 = 1_800_000_000
  fs.writeFileSync(path.join(f.live, 'agent-a2.meta.json'), '{}')
  fs.writeFileSync(path.join(f.live, 'agent-a2.jsonl'), '')
  fs.utimesSync(path.join(f.live, 'agent-a2.meta.json'), t0, t0)
  fs.utimesSync(path.join(f.live, 'agent-a2.jsonl'), t0 + 564, t0 + 564) // 9.4 minutes
  const r = extract(f)
  assert.equal(r.code, 0, r.err)
  const written = read(path.join(f.runDir, 'gate.json'))
  assert.equal(written.outcome, 'awaiting-plan-approval')
  assert.deepEqual(written.timing, [
    { label: 'research', outputChars: JSON.stringify(REQ).length },
    { label: 'plan', minutes: 9.4, outputChars: JSON.stringify(PLAN).length },
  ])
  assert.deepEqual(r.json.timing, written.timing)
  assert.ok(r.json.written.includes(path.join(path.resolve(f.runDir), 'gate.json')))
})

scenario('a build result with batch.index 2 writes changes-b2.json with only contract fields', () => {
  const build = { outcome: 'passed', batch: { index: 2, count: 3, title: 'b' }, changes: [], verifyPassed: true, internalNotes: 'drop me' }
  const f = fixture({ journalText: journal(started('a1', 'implement:1', 'Implement'), result('a1', { status: 'done' })), final: { result: build, args: {} } })
  const r = extract(f)
  assert.equal(r.code, 0, r.err)
  assert.deepEqual(read(path.join(f.runDir, 'changes-b2.json')), { outcome: 'passed', batch: build.batch, changes: [], verifyPassed: true })
  assert.ok(!fs.existsSync(path.join(f.runDir, 'changes.json')))
  assert.deepEqual(r.json.missing, ['requirements', 'design', 'plan'])
})

scenario('a stop before the build began is written to gate.json, not to a change review', () => {
  const stopped = { outcome: 'error', reason: 'no-answer', failedAgent: 'plan', notes: 'plan got no answer' }
  const f = fixture({ journalText: journal(started('a1', 'research'), result('a1', REQ)), final: { result: stopped, args: {} } })
  const r = extract(f)
  assert.equal(r.code, 0, r.err)
  assert.equal(read(path.join(f.runDir, 'gate.json')).failedAgent, 'plan')
  assert.ok(!fs.existsSync(path.join(f.runDir, 'changes.json')))
})

scenario('a build that stopped on its first agent still writes a change file, with the reason', () => {
  const stopped = { outcome: 'error', reason: 'no-answer', failedAgent: 'implement:1', notes: 'n', changedFiles: [] }
  const f = fixture({ journalText: journal(started('a1', 'implement:1', 'Implement'), failed('a1')), final: { result: stopped, args: {} } })
  const r = extract(f)
  assert.equal(r.code, 0, r.err)
  assert.deepEqual(read(path.join(f.runDir, 'changes.json')), { outcome: 'error', changedFiles: [], reason: 'no-answer', failedAgent: 'implement:1', notes: 'n' })
  assert.ok(!fs.existsSync(path.join(f.runDir, 'gate.json')))
})

scenario('run not found exits 2 with one plain line naming where it looked', () => {
  const f = fixture({ extraSessions: 1 })
  const r = extract(f)
  assert.equal(r.code, 2)
  assert.equal(r.out, '')
  assert.equal(r.err.trim().split('\n').length, 1)
  assert.ok(r.err.includes(f.projects) && /fallback/.test(r.err))
  assert.ok(!/\n\s+at /.test(r.err), 'no stack trace')
})

scenario('the run is found in a second project/session directory', () => {
  const f = fixture({ project: '-work-zeta', session: 'sess-9999', extraSessions: 2, journalText: journal(started('a1', 'plan'), result('a1', PLAN)) })
  const r = extract(f)
  assert.equal(r.code, 0, r.err)
  assert.ok(fs.existsSync(path.join(f.runDir, 'plan.json')))
})

// ── CLI: manifest ───────────────────────────────────────────────────────────
scenario('--manifest is one line, omits researchNotes, keeps step title and files, drops blocking questions, design null', () => {
  const dir = path.join(ROOT, `case${++n}`, 'run')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'requirements.json'), JSON.stringify(REQ, null, 2))
  fs.writeFileSync(path.join(dir, 'plan.json'), JSON.stringify({ ...PLAN, batches: [{ title: 'one', steps: [1, 2], why: 'w' }] }, null, 2))
  const r = cli('--manifest', '--run-dir', dir)
  assert.equal(r.code, 0, r.err)
  assert.equal(r.out.trim().split('\n').length, 1)
  const m = r.json
  assert.ok(!('researchNotes' in m.research))
  assert.deepEqual(m.research.openQuestions.map((q) => q.question), ['which color?'])
  assert.deepEqual(m.plan.steps, [{ title: 'Add listener', files: ['a.ts'] }, { title: 'Add dialog', files: ['b.tsx'] }])
  assert.deepEqual(m.plan.batches, [{ title: 'one', steps: [1, 2], why: 'w' }])
  assert.equal(m.plan.path, path.join(path.resolve(dir), 'plan.json'))
  assert.equal(m.design, null)
  const withDesign = manifestFrom({ requirements: REQ, design: { sections: [{ kind: 'api' }, { kind: 'query' }, { kind: 'api' }] }, plan: PLAN }, dir)
  assert.deepEqual(withDesign.design.kinds, ['api', 'query'])
  assert.deepEqual(withDesign.plan.batches, [])
})

scenario('--manifest exits 2 on a hand-broken plan.json, naming the file and the parse position', () => {
  const dir = path.join(ROOT, `case${++n}`, 'run')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'requirements.json'), JSON.stringify(REQ))
  fs.writeFileSync(path.join(dir, 'plan.json'), '{ "summary": "s", "steps": [ { "title": "a", } ] }')
  const r = cli('--manifest', '--run-dir', dir)
  assert.equal(r.code, 2)
  assert.equal(r.out, '')
  assert.ok(r.err.includes(path.join(dir, 'plan.json')), r.err)
  assert.match(r.err, /position \d+/)
  const noReq = cli('--manifest', '--run-dir', path.join(ROOT, 'nowhere'))
  assert.equal(noReq.code, 2)
})

// ── runner ──────────────────────────────────────────────────────────────────
let failedCount = 0
for (const s of scenarios) {
  try {
    await s.check()
    console.log(`✓ ${s.name}`)
  } catch (e) {
    failedCount++
    console.log(`✗ ${s.name}\n    ${String(e.message).split('\n').join('\n    ')}`)
  }
}
fs.rmSync(ROOT, { recursive: true, force: true })
console.log(`\n${scenarios.length - failedCount}/${scenarios.length} scenarios passed`)
process.exit(failedCount ? 1 : 0)
