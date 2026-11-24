#!/usr/bin/env node
// Architecture fitness rules: engineering constraints the repository checks with its OWN tools (a linter
// rule, an import checker, a query-count test), one JSON file per rule in `.masterdevs/rules/`.
//
//   node fitness.mjs list     [--repo <dir>]
//   node fitness.mjs run      [--files a,b | --since <label> --run-dir <dir>] [--rule <id>] [--out <file>] [--repo <dir>]
//   node fitness.mjs baseline --rule <id> --by <person> [--repo <dir>]   # accept today's violations as known debt
//   node fitness.mjs validate [--examples] [--repo <dir>]                 # shapes; with --examples, run each rule on its examples
//
// There is no rule language. A rule names a command and how to read its result:
//
//   { "schema": "rule/1", "id": "no-db-in-views", "version": 1, "name": "Views never query the database",
//     "category": "architecture", "severity": "high", "mode": "new", "scope": ["src/views/**"],
//     "command": "npx eslint --no-eslintrc --rule 'no-restricted-imports: [2, \"db\"]' --format unix {files}",
//     "adapter": "lines", "remediation": "Call a service in src/services/ instead.",
//     "examples": { "pass": ["src/views/ok.js"], "fail": ["tests/fitness/bad-view.js"] } }
//
// `adapter`: `exit` — a non-zero exit is one violation; `lines` (default) — each output line shaped
// `path:line[:col]: message` is one violation (`linePattern` overrides the shape with named groups
// file, line and message). `{files}` in the command becomes the in-scope files; without it the command
// checks the whole repository.
//
// AUTHORITY. A rule blocks only when an APPROVED pattern (`patterns.mjs`) names it in a mandatory
// constraint (`"check": "<rule id>"`). That pattern supplies its owner, its approval and its exceptions.
// Any other rule is advisory at most, whatever its `mode` says — so a rule proposed from recurring
// review findings informs and never blocks until a person approves the pattern behind it.
//
// MODES: observe (record only), advisory (report), new (no violation outside the baseline), worsening
// (no file gets more violations than its baseline), enforce (no violation at all). The baseline in
// `.masterdevs/rules/baseline.json` is written by a person with `baseline`, never by an agent. A
// `critical` rule ignores the baseline: known debt never hides a critical risk.
//
// Every result is a `verification/1` record with `kind: "deterministic"`, so it is never mistaken for a
// reviewer's judgment. A mandatory rule that could not run is never passed (see `overallOutcome`).
//
// Exit codes: 0 no mandatory rule failed, 1 a mandatory rule failed or could not run (validate: a
// problem was found), 2 usage error. Output is JSON on stdout.

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { UsageError, changedSince, git, globMatch, overallOutcome, runCommand, validate, zsplit } from './harness.mjs'
import { loadPatterns } from './patterns.mjs'

export const RULES_REL = path.join('.masterdevs', 'rules')
const BASELINE_FILE = 'baseline.json'
const DEFAULT_LINE = /^(?<file>[^\s:][^:]*):(?<line>\d+)(?::\d+)?:\s*(?<message>.+)$/
const MAX_EVIDENCE = 20
const today = () => new Date().toISOString().slice(0, 10)

const readJson = (file) => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch (e) { throw new UsageError(`${file} is not valid JSON: ${e.message}`) }
}

export function loadRules(repo) {
  const dir = path.join(repo, RULES_REL)
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir).filter((f) => f.endsWith('.json') && f !== BASELINE_FILE).sort()
    .map((f) => ({ file: path.join(RULES_REL, f), ...readJson(path.join(dir, f)) }))
}

const baselinePath = (repo) => path.join(repo, RULES_REL, BASELINE_FILE)
const loadBaseline = (repo) => (fs.existsSync(baselinePath(repo)) ? readJson(baselinePath(repo)) : {})

// ── Authority ───────────────────────────────────────────────────────────────

// The approved pattern that makes this rule mandatory, and the exceptions that pattern grants.
export function authorityOf(rule, { patterns, exceptions }, now = today()) {
  const pattern = patterns.find((p) => p.status === 'approved'
    && (p.constraints || []).some((c) => c && c.mandatory && c.check === rule.id))
  if (!pattern) return null
  const live = exceptions.filter((e) => e.pattern === pattern.id && e.version === pattern.version && !(e.expires < now))
  return { pattern: pattern.id, version: pattern.version, exceptions: live }
}

export const effectiveMode = (rule, authority) =>
  authority || rule.mode === 'observe' ? rule.mode : 'advisory'

// ── Reading a tool's result ─────────────────────────────────────────────────

export function violationsOf(rule, result) {
  if ((rule.adapter || 'lines') === 'exit') {
    if (result.exit === 0) return []
    const first = (result.outputTail || '').split('\n').find((l) => l.trim()) || `exit ${result.exit}`
    return [{ file: null, line: null, message: first.trim() }]
  }
  const shape = rule.linePattern ? new RegExp(rule.linePattern) : DEFAULT_LINE
  const out = []
  for (const line of (result.output || '').split('\n')) {
    const m = line.trim().match(shape)
    if (m && m.groups && m.groups.message) {
      out.push({ file: m.groups.file ? m.groups.file.replace(/^\.\//, '') : null,
        line: m.groups.line ? Number(m.groups.line) : null, message: m.groups.message.trim() })
    }
  }
  return out
}

// Line numbers move with every edit above them, so a violation is known by its file and its message.
const keyOf = (v) => `${v.file || ''}::${v.message}`

// Split today's violations against the accepted baseline, counting each key as often as it occurs.
export function compare(current, baselineKeys) {
  const left = new Map()
  for (const k of baselineKeys) left.set(k, (left.get(k) || 0) + 1)
  const fresh = [], known = []
  for (const v of current) {
    const k = keyOf(v)
    if (left.get(k)) { left.set(k, left.get(k) - 1); known.push(v) } else fresh.push(v)
  }
  const resolved = [...left].flatMap(([k, n]) => Array(n).fill(k))
  return { fresh, known, resolved }
}

const perFile = (keys) => {
  const m = new Map()
  for (const k of keys) { const f = k.split('::')[0]; m.set(f, (m.get(f) || 0) + 1) }
  return m
}

// ── Running one rule ────────────────────────────────────────────────────────

const inScope = (rule, f) => !(rule.scope && rule.scope.length) || rule.scope.some((g) => globMatch(g, f))

export async function runRule(repo, rule, { files, authority, baseline, revision, rerun }) {
  const mode = effectiveMode(rule, authority)
  // Only a rule an approved pattern backs keeps a blocking mode (see effectiveMode).
  const mandatory = ['new', 'worsening', 'enforce'].includes(mode)
  const record = (outcome, extra) => ({
    schema: 'verification/1', check: rule.id, checkVersion: String(rule.version), revision, outcome, mandatory,
    kind: 'deterministic', mode, severity: rule.severity, pattern: authority ? `${authority.pattern} v${authority.version}` : null,
    remediation: rule.remediation, rerun, ...extra,
  })
  const targets = files.filter((f) => inScope(rule, f))
  // Nothing this rule governs changed: not applicable, which is not a pass and not a failure.
  if (!targets.length) return record('skipped', { mandatory: false, command: rule.command, evidence: [], reason: 'no file in scope' })

  const started = Date.now()
  const result = await runCommand(rule.command, targets, repo, rule.timeoutSeconds || 120)
  const durationMs = Date.now() - started
  const evidenceOf = (observation, file) => ({ schema: 'evidence/1', source: 'command', revision,
    ...(file ? { path: file } : {}), observation, provenance: result.command, confidence: 'high' })
  if (result.exit === 127) return record('unavailable', { command: result.command, durationMs, evidence: [], reason: result.outputTail })
  if (result.timedOut) return record('error', { command: result.command, durationMs, evidence: [], reason: 'timed out' })

  const found = violationsOf(rule, result)
  if (result.exit !== 0 && !found.length) {
    return record('error', { command: result.command, durationMs, evidence: [], reason: `exit ${result.exit} with no violation it could name: ${result.outputTail}` })
  }
  // A whole-repository command may report files outside this change; on a targeted run only those count.
  const relevant = rule.command.includes('{files}') ? found : found.filter((v) => !v.file || targets.includes(v.file))
  const excepted = relevant.filter((v) => v.file && authority && authority.exceptions.some((e) => (e.scope || []).some((g) => globMatch(g, v.file))))
  const counted = relevant.filter((v) => !excepted.includes(v))
  // Known debt never hides a critical risk.
  const accepted = rule.severity === 'critical' ? [] : ((baseline[rule.id] && baseline[rule.id].violations) || [])
    .filter((k) => targets.includes(k.split('::')[0]) || !k.split('::')[0])
  const { fresh, known, resolved } = compare(counted, accepted)

  let failing
  if (mode === 'new') failing = fresh
  else if (mode === 'worsening') {
    const before = perFile(accepted), now = perFile(counted.map(keyOf))
    failing = counted.filter((v) => (now.get(v.file || '') || 0) > (before.get(v.file || '') || 0))
  } else failing = counted   // enforce reports every one; observe and advisory report them without blocking

  const evidence = failing.length
    ? failing.slice(0, MAX_EVIDENCE).map((v) => evidenceOf(`${v.file ? `${v.file}${v.line ? `:${v.line}` : ''}: ` : ''}${v.message}`, v.file))
    : [evidenceOf(`no ${mode === 'enforce' ? '' : 'new '}violation in ${targets.length} file(s)`)]
  return record(failing.length ? 'failed' : 'passed', {
    command: result.command, durationMs, evidence,
    baseline: fresh.length ? 'new' : resolved.length ? 'resolved' : known.length ? 'preexisting' : 'unchanged',
    violations: { failing: failing.length, new: fresh.length, known: known.length, resolved: resolved.length,
      excepted: excepted.map((v) => `${v.file}: ${v.message}`) },
  })
}

// ── Commands ────────────────────────────────────────────────────────────────

const trackedFiles = (repo) => zsplit(git(repo, ['ls-files', '-z']).out)

export async function runAll(repo, { files, ruleId, now = today() }) {
  const rules = loadRules(repo).filter((r) => !ruleId || r.id === ruleId)
  if (ruleId && !rules.length) throw new UsageError(`no rule ${ruleId}`)
  const catalog = loadPatterns(repo)
  const baseline = loadBaseline(repo)
  const head = git(repo, ['rev-parse', 'HEAD'])
  const revision = head.ok ? head.out.trim() : 'unborn'
  const targeted = files !== null
  const list = targeted ? files : trackedFiles(repo)
  const records = []
  for (const rule of rules) {
    const rerun = `node ${fileURLToPath(import.meta.url)} run --rule ${rule.id}${targeted ? ` --files ${list.join(',')}` : ''}`
    records.push(await runRule(repo, rule, { files: list, authority: authorityOf(rule, catalog, now), baseline, revision, rerun }))
  }
  // Advisory and skipped records never block (they carry `mandatory: false`); no rules at all is "unavailable".
  const overall = overallOutcome(records)
  return { outcome: overall.outcome, reasons: overall.reasons, records,
    blocking: records.filter((r) => r.mandatory && r.outcome !== 'passed').map((r) => r.check) }
}

export async function writeBaseline(repo, ruleId, by, now = today()) {
  if (!by) throw new UsageError('baseline needs --by <person>: only a person accepts known debt')
  const rule = loadRules(repo).find((r) => r.id === ruleId)
  if (!rule) throw new UsageError(`no rule ${ruleId}`)
  if (rule.severity === 'critical') throw new UsageError(`${ruleId} is critical: a critical rule never accepts known violations`)
  const result = await runCommand(rule.command, trackedFiles(repo).filter((f) => inScope(rule, f)), repo, rule.timeoutSeconds || 120)
  if (result.exit === 127 || result.timedOut) throw new UsageError(`${ruleId} could not run: ${result.outputTail}`)
  const violations = violationsOf(rule, result).map(keyOf)
  const all = loadBaseline(repo)
  const head = git(repo, ['rev-parse', 'HEAD'])
  all[ruleId] = { version: rule.version, by, at: now, revision: head.ok ? head.out.trim() : 'unborn', violations }
  fs.mkdirSync(path.join(repo, RULES_REL), { recursive: true })
  fs.writeFileSync(baselinePath(repo), JSON.stringify(all, null, 2) + '\n')
  return { rule: ruleId, accepted: violations.length }
}

export async function check(repo, { examples = false } = {}) {
  const rules = loadRules(repo)
  const catalog = loadPatterns(repo)
  const problems = [], notes = []
  const ids = new Set()
  for (const r of rules) {
    const { file, ...rule } = r
    problems.push(...validate('rule', rule, file))
    if (ids.has(r.id)) problems.push(`${file}: id "${r.id}" is used twice`)
    ids.add(r.id)
    if (path.basename(file, '.json') !== r.id) problems.push(`${file}: the file name must be the id, "${r.id}.json"`)
    if (r.linePattern) { try { new RegExp(r.linePattern) } catch (e) { problems.push(`${file}: linePattern does not compile: ${e.message}`) } }
    if (!authorityOf(r, catalog)) notes.push(`${r.id}: no approved pattern makes it mandatory, so it is advisory at most`)
    // A rule is only as good as its examples: each must pass or fail the way its author said.
    if (examples && r.examples) {
      for (const [want, list] of [['pass', r.examples.pass || []], ['fail', r.examples.fail || []]]) {
        for (const ex of list) {
          const res = await runCommand(r.command, [ex], repo, r.timeoutSeconds || 120)
          const n = violationsOf(r, res).length
          if (want === 'pass' && n) problems.push(`${file}: example ${ex} should pass but has ${n} violation(s) — a false positive`)
          if (want === 'fail' && !n) problems.push(`${file}: example ${ex} should fail but the rule found nothing`)
        }
      }
    }
  }
  return { rules: rules.length, problems, notes }
}

// ── Main ────────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const [command, ...rest] = argv
  const opts = { command, repo: process.cwd(), examples: false }
  const valued = new Set(['--repo', '--files', '--since', '--run-dir', '--rule', '--out', '--by'])
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]
    if (a === '--examples') opts.examples = true
    else if (valued.has(a)) {
      const v = rest[i + 1]
      if (v === undefined || v.startsWith('--')) throw new UsageError(`${a} needs a value`)
      opts[a.slice(2).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = v
      i++
    } else throw new UsageError(`unknown argument ${a}`)
  }
  return opts
}

async function main(opts) {
  const repo = path.resolve(opts.repo)
  switch (opts.command) {
    case 'list':
      return { code: 0, out: loadRules(repo).map(({ id, version, name, severity, mode }) => ({ id, version, name, severity, mode })) }
    case 'run': {
      let files = null
      if (opts.files !== undefined) files = opts.files.split(',').filter(Boolean)
      else if (opts.since) files = changedSince(repo, opts.runDir, opts.since).changes.filter((c) => c.status !== 'D').map((c) => c.file)
      const out = await runAll(repo, { files, ruleId: opts.rule })
      if (opts.out) fs.writeFileSync(opts.out, JSON.stringify(out, null, 2) + '\n')
      return { code: out.blocking.length ? 1 : 0, out }
    }
    case 'baseline':
      if (!opts.rule) throw new UsageError('baseline needs --rule <id>')
      return { code: 0, out: await writeBaseline(repo, opts.rule, opts.by) }
    case 'validate': {
      const out = await check(repo, { examples: opts.examples })
      return { code: out.problems.length ? 1 : 0, out }
    }
    default:
      throw new UsageError('usage: fitness.mjs list|run|baseline|validate (see the header of this file)')
  }
}

const invokedDirectly = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])
if (invokedDirectly) {
  try {
    const { code, out } = await main(parseArgs(process.argv.slice(2)))
    process.stdout.write(JSON.stringify(out) + '\n')
    process.exit(code)
  } catch (e) {
    if (!(e instanceof UsageError)) throw e
    process.stderr.write(`fitness: ${e.message}\n`)
    process.exit(2)
  }
}
