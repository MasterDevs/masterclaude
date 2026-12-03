#!/usr/bin/env node
// Model-free checks for plugins/masterdevs/scripts/playbook.mjs: the promotion gate, and the record of a
// bug that reached the user after a run. Every scenario runs the real CLI against a playbook built under
// the OS temp directory.
//
//   node scripts/playbook-scenarios.mjs        # exit 1 on any failure

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'plugins', 'masterdevs', 'scripts', 'playbook.mjs')
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'playbook-'))
const PROMOTED_HEADER = '# Correctness Lessons (promoted)\nPromotion gate: recurrence >=2 OR human confirmation.\n[seed v1 — empty]\n'

let n = 0
function playbook(files = {}) {
  const dir = path.join(ROOT, `case${++n}`)
  fs.mkdirSync(path.join(dir, 'lessons'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'lessons', 'correctness.md'), PROMOTED_HEADER)
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true })
    fs.writeFileSync(path.join(dir, rel), text)
  }
  return dir
}
const run = (dir, ...args) => {
  const r = spawnSync(process.execPath, [CLI, '--playbook-dir', dir, ...args], { encoding: 'utf8' })
  return { code: r.status, out: r.stdout, err: r.stderr }
}
const read = (dir, rel) => fs.readFileSync(path.join(dir, rel), 'utf8')
const exists = (dir, rel) => fs.existsSync(path.join(dir, rel))
const escape = (dir, ...extra) => run(dir, '--record-escape', '--type', 'edge-case', '--missed-by', 'review',
  '--summary', 'An empty list stopped the export', '--date', '2026-01-15', ...extra)
const LESSON = 'List every form a value can take before a loop reads it'

const scenarios = []
const scenario = (name, fn) => scenarios.push([name, fn])

// ── The promotion gate ─────────────────────────────────────────────────────

const SEEN_TWICE = '# candidates\n\n## Check the empty case\n- **Provenance:** run A\n- **Provenance:** run B\n'

scenario('a lesson seen twice is proposed, not promoted: nothing moves without a person', () => {
  const dir = playbook({ 'lessons/correctness.candidates.md': SEEN_TWICE })
  const status = run(dir, '--status')
  assert.match(status.out, /1 proposed candidate/)
  assert.match(status.out, /lessons\/correctness: Check the empty case \(seen 2x\)/)
  const bare = run(dir, '--promote')
  assert.equal(bare.code, 2, 'promote with no named entry is refused')
  assert.match(bare.err, /--only/)
  assert.equal(read(dir, 'lessons/correctness.md'), PROMOTED_HEADER)
  assert.equal(read(dir, 'lessons/correctness.candidates.md'), SEEN_TWICE)
})

scenario('a person approves a lesson by its title, and it leaves the staging file', () => {
  const dir = playbook({ 'lessons/correctness.candidates.md': SEEN_TWICE +
    '\n## Name the unit\n- **Provenance:** run A\n- **Provenance:** run B\n' })
  assert.equal(run(dir, '--promote', '--only', 'Check the empty case').code, 0)
  assert.match(read(dir, 'lessons/correctness.md'), /## Check the empty case/)
  assert.doesNotMatch(read(dir, 'lessons/correctness.md'), /Name the unit/, 'a proposed entry nobody named stays staged')
  assert.doesNotMatch(read(dir, 'lessons/correctness.candidates.md'), /Check the empty case/)
  assert.match(read(dir, 'lessons/correctness.candidates.md'), /Name the unit/)
})

scenario('a lesson seen once may be approved by hand; an unknown title promotes nothing', () => {
  const once = '# candidates\n\n## Check the empty case\n- **Provenance:** run A\n'
  const dir = playbook({ 'lessons/correctness.candidates.md': once })
  assert.match(run(dir, '--status').out, /Nothing proposed yet/, 'one sighting is not a proposal')
  const typo = run(dir, '--promote', '--only', 'Check the empty case', '--only', 'Chek the empty case')
  assert.equal(typo.code, 2)
  assert.match(typo.err, /not staged: "Chek the empty case"/)
  assert.equal(read(dir, 'lessons/correctness.md'), PROMOTED_HEADER, 'a typo in one name promotes none of them')
  run(dir, '--promote', '--only', 'Check the empty case')
  assert.match(read(dir, 'lessons/correctness.md'), /## Check the empty case/)
})

scenario('a dry run changes nothing', () => {
  const staged = SEEN_TWICE
  const dir = playbook({ 'lessons/correctness.candidates.md': staged })
  run(dir, '--promote', '--only', 'Check the empty case', '--dry-run')
  assert.equal(read(dir, 'lessons/correctness.md'), PROMOTED_HEADER)
  assert.equal(read(dir, 'lessons/correctness.candidates.md'), staged)
})

// ── A bug found after a run ────────────────────────────────────────────────

scenario('recording a bug appends one line to the record', () => {
  const dir = playbook()
  const r = escape(dir)
  assert.equal(r.code, 0, r.err)
  const lines = read(dir, 'escapes.jsonl').trim().split('\n').map((l) => JSON.parse(l))
  assert.deepEqual(lines, [{ date: '2026-01-15', type: 'edge-case', missedBy: 'review',
    summary: 'An empty list stopped the export', lens: null, lesson: null }])
  assert.equal(JSON.parse(r.out).staged, 'none')
})

scenario('a second bug is added to the record, not written over it', () => {
  const dir = playbook()
  escape(dir)
  run(dir, '--record-escape', '--type', 'logic', '--missed-by', 'verify', '--summary', 'Refund totals were wrong', '--date', '2026-01-16')
  const lines = read(dir, 'escapes.jsonl').trim().split('\n').map((l) => JSON.parse(l))
  assert.deepEqual(lines.map((l) => l.missedBy), ['review', 'verify'])
})

scenario('a bug recorded with no lesson stages nothing', () => {
  const dir = playbook()
  escape(dir)
  assert.equal(exists(dir, 'lessons/correctness.candidates.md'), false)
})

scenario('a bug recorded with a lesson stages it — and does not promote it directly', () => {
  const dir = playbook()
  const r = escape(dir, '--lesson', LESSON)
  assert.equal(JSON.parse(r.out).staged, 'new')
  const staged = read(dir, 'lessons/correctness.candidates.md')
  assert.match(staged, new RegExp(`## ${LESSON}`))
  assert.match(staged, /\*\*Escaped:\*\* 2026-01-15 — edge-case, missed by review: An empty list stopped the export/)
  // Recording only stages. The promoted lane changes at the gate, nowhere else.
  assert.equal(read(dir, 'lessons/correctness.md'), PROMOTED_HEADER)
})

scenario('a lesson a bug escaped past is proposed at once, without a second sighting, and a person promotes it', () => {
  const dir = playbook()
  escape(dir, '--lesson', LESSON)
  assert.match(run(dir, '--status').out, /1 proposed candidate/)
  assert.equal(read(dir, 'lessons/correctness.md'), PROMOTED_HEADER)
  run(dir, '--promote', '--only', LESSON)
  assert.match(read(dir, 'lessons/correctness.md'), new RegExp(`## ${LESSON}`))
  assert.doesNotMatch(read(dir, 'lessons/correctness.candidates.md'), new RegExp(LESSON))
})

scenario('the same lesson recorded again adds a sighting to the staged entry', () => {
  const dir = playbook()
  escape(dir, '--lesson', LESSON)
  const r = run(dir, '--record-escape', '--type', 'data', '--missed-by', 'tests', '--summary', 'A missing field broke the import',
    '--lesson', LESSON, '--date', '2026-02-01')
  assert.equal(JSON.parse(r.out).staged, 'bumped')
  const staged = read(dir, 'lessons/correctness.candidates.md')
  assert.equal(staged.match(/^## /gm).length, 1, 'one entry, not two')
  assert.equal(staged.match(/\*\*Escaped:\*\*/g).length, 2)
})

scenario('a lesson goes to the lane that was named, and other staged lessons are kept', () => {
  const dir = playbook({ 'lessons/security.candidates.md': '# Security candidates\n\n## Check the caller on every new route\n- **Provenance:** run A\n' })
  escape(dir, '--lesson', 'Reject a path that leaves the upload folder', '--lens', 'security')
  const staged = read(dir, 'lessons/security.candidates.md')
  assert.match(staged, /^# Security candidates/)
  assert.match(staged, /## Check the caller on every new route\n- \*\*Provenance:\*\* run A/)
  assert.match(staged, /## Reject a path that leaves the upload folder/)
  assert.equal(exists(dir, 'lessons/correctness.candidates.md'), false)
})

scenario('an unknown type, an unknown step, a missing summary and a bad lane are each refused', () => {
  const dir = playbook()
  const bad = [
    ['--record-escape', '--type', 'typo', '--missed-by', 'review', '--summary', 'x'],
    ['--record-escape', '--type', 'logic', '--missed-by', 'someone', '--summary', 'x'],
    ['--record-escape', '--type', 'logic', '--missed-by', 'review'],
    ['--record-escape', '--type', 'logic', '--missed-by', 'review', '--summary', 'x', '--lesson', 'y', '--lens', '../outside'],
    ['--record-escape', '--type', 'logic', '--missed-by', 'review', '--summary', 'x', '--date', 'yesterday'],
  ]
  for (const args of bad) {
    const r = run(dir, ...args)
    assert.equal(r.code, 2, `accepted: ${args.join(' ')}`)
    assert.match(r.err, /^playbook: /)
    assert.doesNotMatch(r.err, /\n\s+at /, 'a usage mistake must not print a stack trace')
  }
  assert.equal(exists(dir, 'escapes.jsonl'), false, 'a refused record must write nothing')
  assert.equal(exists(path.dirname(dir), 'outside.candidates.md'), false)
})

scenario('recording into a playbook that does not exist fails loudly', () => {
  const r = run(path.join(ROOT, 'never-created'), '--record-escape', '--type', 'logic', '--missed-by', 'review', '--summary', 'x')
  assert.equal(r.code, 2)
  assert.match(r.err, /no playbook at/)
})

scenario('a dry run records nothing', () => {
  const dir = playbook()
  const r = escape(dir, '--lesson', LESSON, '--dry-run')
  assert.equal(JSON.parse(r.out).recorded, false)
  assert.equal(exists(dir, 'escapes.jsonl'), false)
  assert.equal(exists(dir, 'lessons/correctness.candidates.md'), false)
})

scenario('status shows where bugs got through, most frequent first', () => {
  const dir = playbook()
  escape(dir)
  escape(dir)
  run(dir, '--record-escape', '--type', 'logic', '--missed-by', 'verify', '--summary', 'Refund totals were wrong')
  const { out } = run(dir, '--status')
  assert.match(out, /Bugs found after a run: 3/)
  assert.match(out, /missed by: review 2, verify 1/)
  assert.match(out, /type: +edge-case 2, logic 1/)
})

scenario('status says nothing about bugs when none are recorded, and survives a damaged line', () => {
  const clean = playbook()
  assert.doesNotMatch(run(clean, '--status').out, /Bugs found after a run/)
  const dir = playbook()
  escape(dir)
  fs.appendFileSync(path.join(dir, 'escapes.jsonl'), '{not json\n')
  const r = run(dir, '--status')
  assert.equal(r.code, 0, r.err)
  assert.match(r.out, /Bugs found after a run: 1/)
})

let failed = 0
for (const [name, fn] of scenarios) {
  try { fn(); console.log(`✓ ${name}`) } catch (e) { failed++; console.log(`✗ ${name}\n    ${String(e.message).split('\n').join('\n    ')}`) }
}
fs.rmSync(ROOT, { recursive: true, force: true })
console.log(`\n${scenarios.length - failed}/${scenarios.length} playbook scenarios passed`)
process.exit(failed ? 1 : 0)
