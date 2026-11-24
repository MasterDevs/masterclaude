#!/usr/bin/env node
// Copies a workflow run's agent results into the run directory, and prints the small manifest the
// next workflow call needs.
//
//   node run-artifacts.mjs <runId> --run-dir <dir> [--projects-dir <dir>]   # extract
//   node run-artifacts.mjs --manifest --run-dir <dir>                        # manifest
//
// Why this exists: a workflow script cannot touch the filesystem, so the feature loop used to have each
// agent write its result to a file by hand as well as return it. That doubled the slowest part of the
// run — model output. Claude Code already records every agent's full result in the run's journal
// (layout documented in hooks/lib/run-source.mjs), so copying from there costs no model time at all.
//
// The files written follow the run artifact contract (requirements.json, design.json, plan.json,
// gate.json, changes[-b<n>].json). A person may hand-edit them between calls, so extraction only ever
// writes what THIS journal produced and never removes or blanks anything else.
//
// Output is one line of JSON on stdout. Problems are one plain line on stderr — never a stack trace,
// because the reader is a model following instructions, and a trace only invites it to debug us.

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

// Which agent labels carry each artifact. Retries and revisions come later in the journal than the
// first attempt, so "last successful result in journal order" picks the newest good one.
const LABELS = {
  // 'refine' is the label the Research step had before it was renamed: the record of an older run has it.
  requirements: ['research', 'refine'],
  design: ['design', 'design (retry 1)', 'design:revised', 'design:revised (retry 1)'],
  plan: ['plan', 'plan (retry 1)', 'plan:revised', 'plan:revised (retry 1)'],
}
const ARTIFACTS = Object.keys(LABELS)

// The fields a build call's result shares with changes.json. Anything else the workflow returns
// (debug data, previews) stays out, so the review page reads a stable shape.
const CHANGES_FIELDS = ['outcome', 'batch', 'rework', 'changes', 'tests', 'verifyPassed', 'liveProven', 'results',
  'notYet', 'unresolvedBlocking', 'conflicts', 'impossibleCriteria', 'environmentIssues', 'escalations',
  'agentFailures', 'verifyNeedsApproval', 'refactors', 'hygiene', 'growthChecks', 'commit', 'changedFiles', 'base',
  'reason', 'failedAgent', 'notes']

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

// ── pure parts ──────────────────────────────────────────────────────────────

// The journal is append-only JSONL. The label lives only on `started`, so results are joined to
// labels by agentId. The last line may still be being written; a line that does not parse is skipped.
export function parseJournal(text) {
  const agents = new Map()
  for (const line of String(text || '').split('\n')) {
    if (!line.trim()) continue
    let ev
    try { ev = JSON.parse(line) } catch { continue }
    if (!isObj(ev) || typeof ev.agentId !== 'string') continue
    if (ev.type === 'started') {
      agents.set(ev.agentId, { agentId: ev.agentId, label: String(ev.label ?? ''),
        phase: typeof ev.phase === 'string' ? ev.phase : null, state: 'running', result: null })
    } else if (agents.has(ev.agentId)) {
      const a = agents.get(ev.agentId)
      if (ev.type === 'result') {
        a.state = 'done'
        let r = ev.result ?? null
        // Some agents return their JSON as text; a string that is not JSON stays a string and
        // fails the shape check later, where it gets a reason instead of a crash.
        if (typeof r === 'string') { try { r = JSON.parse(r) } catch { /* keep the text */ } }
        a.result = r
      } else if (ev.type === 'failed') {
        a.state = 'failed'
      }
    }
  }
  return { agents: [...agents.values()] }
}

const succeeded = (a) => a.state === 'done' && a.result !== null && a.result !== undefined && a.result !== '' &&
  !(isObj(a.result) && Object.keys(a.result).length === 0)

// The minimum each consumer relies on. Returns a reason, or null when the shape is good enough.
function shapeProblem(artifact, v) {
  if (!isObj(v)) return 'result is not a JSON object'
  if (artifact === 'requirements') {
    if (typeof v.requirements !== 'string') return '`requirements` is not a string'
    if (!Array.isArray(v.successCriteria)) return '`successCriteria` is not an array'
  } else if (artifact === 'design') {
    if (!Array.isArray(v.sections)) return '`sections` is not an array'
  } else if (artifact === 'plan') {
    if (!Array.isArray(v.steps) || v.steps.length === 0) return '`steps` is missing or empty'
  }
  return null
}

// An invalid newest result is reported, not replaced by an older valid one: the older one is what
// the run moved past, and building from it silently would be worse than stopping.
export function pickArtifacts(agents) {
  const out = { requirements: null, design: null, plan: null, invalid: [] }
  for (const artifact of ARTIFACTS) {
    let last = null
    for (const a of agents) if (LABELS[artifact].includes(a.label) && succeeded(a)) last = a
    if (!last) continue
    const reason = shapeProblem(artifact, last.result)
    if (reason) out.invalid.push({ artifact, reason: `${last.label}: ${reason}` })
    else out[artifact] = last.result
  }
  return out
}

export function changesFrom(result) {
  if (!isObj(result)) return {}
  return Object.fromEntries(CHANGES_FIELDS.filter((k) => result[k] !== undefined).map((k) => [k, result[k]]))
}

// What the next workflow call receives in place of the full plan: enough to route and brief agents,
// with paths to the full files for any agent that needs the detail.
export function manifestFrom({ requirements, design, plan }, runDir) {
  const dir = path.resolve(runDir)
  const r = requirements || {}
  const research = {
    requirements: r.requirements,
    successCriteria: r.successCriteria,
    verifyMethod: r.verifyMethod ?? null,
    openQuestions: (Array.isArray(r.openQuestions) ? r.openQuestions : []).filter((q) => !(isObj(q) && q.blocksPlan === true)),
    contractSurfaces: Array.isArray(r.contractSurfaces) ? r.contractSurfaces : [],
  }
  let d = null
  if (design) {
    const kinds = []
    for (const s of Array.isArray(design.sections) ? design.sections : []) {
      if (isObj(s) && typeof s.kind === 'string' && !kinds.includes(s.kind)) kinds.push(s.kind)
    }
    d = { path: path.join(dir, 'design.json'), kinds }
  }
  let p = null
  if (plan) {
    p = {
      path: path.join(dir, 'plan.json'),
      summary: typeof plan.summary === 'string' ? plan.summary : '',
      steps: (Array.isArray(plan.steps) ? plan.steps : []).map((s) => ({
        title: isObj(s) && typeof s.title === 'string' ? s.title : '',
        files: isObj(s) && Array.isArray(s.files) ? s.files : [],
      })),
      batches: (Array.isArray(plan.batches) ? plan.batches : []).filter(isObj).map((b) => ({ title: b.title, steps: b.steps, why: b.why })),
    }
  }
  return { research, design: d, plan: p }
}

// ── filesystem parts ────────────────────────────────────────────────────────

class Stop extends Error {}
const stop = (msg) => { throw new Stop(msg) }

const dirs = (dir) => {
  try { return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => path.join(dir, e.name)) } catch { return [] }
}
const mtime = (file) => { try { return fs.statSync(file).mtimeMs } catch { return null } }

// Run ids are generated, but they still end up in a path: refuse anything that could climb out.
const RUN_ID = /^[A-Za-z0-9_-]{1,80}$/

function findRun(projectsDir, runId) {
  for (const project of dirs(projectsDir)) {
    for (const session of dirs(project)) {
      const live = path.join(session, 'subagents', 'workflows', runId)
      const journal = path.join(live, 'journal.jsonl')
      const final = path.join(session, 'workflows', `${runId}.json`)
      const hasJournal = fs.existsSync(journal)
      const hasFinal = fs.existsSync(final)
      if (hasJournal || hasFinal) return { liveDir: live, journal: hasJournal ? journal : null, final: hasFinal ? final : null }
    }
  }
  return null
}

const writeJson = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n')

function ensureRunDir(runDir) {
  if (!runDir) stop('Missing --run-dir <dir>.')
  try {
    fs.mkdirSync(runDir, { recursive: true })
    if (!fs.statSync(runDir).isDirectory()) stop(`${runDir} is not a directory.`)
    fs.accessSync(runDir, fs.constants.W_OK)
  } catch (e) {
    if (e instanceof Stop) throw e
    stop(`Run directory ${runDir} is not a writable directory (${e.code || e.message}).`)
  }
  return path.resolve(runDir)
}

function extract(runId, runDir, projectsDir) {
  if (!RUN_ID.test(runId)) stop(`"${runId}" is not a workflow run id.`)
  const found = findRun(projectsDir, runId)
  if (!found) {
    stop(`Run ${runId} not found under ${projectsDir} (looked for */*/subagents/workflows/${runId}/journal.jsonl and */*/workflows/${runId}.json). Use the fallback your instructions name.`)
  }
  const dir = ensureRunDir(runDir)

  let text = ''
  if (found.journal) { try { text = fs.readFileSync(found.journal, 'utf8') } catch { text = '' } }
  const { agents } = parseJournal(text)
  const picked = pickArtifacts(agents)

  const written = []
  for (const artifact of ARTIFACTS) {
    if (!picked[artifact]) continue
    const file = path.join(dir, `${artifact}.json`)
    writeJson(file, picked[artifact])
    written.push(file)
  }

  // Wall time from the files Claude writes per agent: meta.json as it starts, the transcript as it
  // works. Without both, the minutes are unknown — omitted, not guessed as zero.
  const timing = agents.filter(succeeded).map((a) => {
    const start = mtime(path.join(found.liveDir, `agent-${a.agentId}.meta.json`))
    const end = mtime(path.join(found.liveDir, `agent-${a.agentId}.jsonl`))
    const entry = { label: a.label }
    if (start !== null && end !== null) entry.minutes = Math.round(Math.max(0, end - start) / 6000) / 10
    entry.outputChars = (typeof a.result === 'string' ? a.result : JSON.stringify(a.result)).length
    return entry
  })

  if (found.final) {
    let record = null
    try { record = JSON.parse(fs.readFileSync(found.final, 'utf8')) } catch { record = null }
    const result = isObj(record) && isObj(record.result) ? record.result : null
    if (result) {
      const outcome = typeof result.outcome === 'string' ? result.outcome : ''
      // A stop before the build began (research, the contract or the plan got no answer) belongs with
      // the gate, not with a change review of work that never started. A build call always reports
      // `changedFiles`, even when it stopped on its first agent.
      const beforeBuild = outcome === 'error' && !('changedFiles' in result)
      if (outcome.startsWith('awaiting-') || outcome === 'needs-clarification' || beforeBuild) {
        const file = path.join(dir, 'gate.json')
        writeJson(file, { ...result, timing })
        written.push(file)
      } else {
        const index = isObj(result.batch) && typeof result.batch.index === 'number' ? result.batch.index : null
        const file = path.join(dir, index === null ? 'changes.json' : `changes-b${index}.json`)
        writeJson(file, changesFrom(result))
        written.push(file)
      }
    }
  }

  const invalidArtifacts = new Set(picked.invalid.map((i) => i.artifact))
  const missing = ARTIFACTS.filter((a) => !picked[a] && !invalidArtifacts.has(a))
  return { runId, written, missing, invalid: picked.invalid, timing }
}

// Reads one run-dir file. Missing → null. Present but broken → stop, naming the file and where the
// parse failed, so the caller fixes the hand edit rather than building from half a plan.
function readArtifact(dir, artifact) {
  const file = path.join(dir, `${artifact}.json`)
  if (!fs.existsSync(file)) return null
  let value
  try {
    value = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (e) {
    stop(`${file} is not valid JSON (${e.message}). Fix the edit, then run --manifest again.`)
  }
  const reason = shapeProblem(artifact, value)
  if (reason) stop(`${file} has the wrong shape: ${reason}. Fix the edit, then run --manifest again.`)
  return value
}

function manifest(runDir) {
  if (!runDir) stop('Missing --run-dir <dir>.')
  const dir = path.resolve(runDir)
  if (!fs.existsSync(path.join(dir, 'requirements.json'))) stop(`${path.join(dir, 'requirements.json')} not found; run the extract step first.`)
  const requirements = readArtifact(dir, 'requirements')
  const design = readArtifact(dir, 'design')
  const plan = readArtifact(dir, 'plan')
  return manifestFrom({ requirements, design, plan }, dir)
}

function parseArgs(argv) {
  const out = { positional: [], runDir: null, projectsDir: null, manifest: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--manifest') out.manifest = true
    else if (a === '--run-dir') out.runDir = argv[++i] ?? null
    else if (a === '--projects-dir') out.projectsDir = argv[++i] ?? null
    else if (a.startsWith('--')) stop(`Unknown option ${a}.`)
    else out.positional.push(a)
  }
  return out
}

function main(argv) {
  const args = parseArgs(argv)
  if (args.manifest) return manifest(args.runDir)
  const runId = args.positional[0]
  if (!runId) stop('Usage: run-artifacts.mjs <runId> --run-dir <dir> [--projects-dir <dir>] | --manifest --run-dir <dir>')
  const projectsDir = args.projectsDir ||
    path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects')
  return extract(runId, args.runDir, projectsDir)
}

const invokedDirectly = (() => {
  try { return fs.realpathSync(process.argv[1] || '') === fs.realpathSync(fileURLToPath(import.meta.url)) } catch { return false }
})()

if (invokedDirectly) {
  try {
    process.stdout.write(JSON.stringify(main(process.argv.slice(2))) + '\n')
  } catch (e) {
    process.stderr.write((e instanceof Stop ? e.message : `run-artifacts failed: ${e?.message || e}`) + '\n')
    process.exit(2)
  }
}
