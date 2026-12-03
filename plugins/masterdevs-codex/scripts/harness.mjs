#!/usr/bin/env node
// The shared base for the feature loop's optional capabilities: one repository config, versioned
// record shapes, an execution record kept in the run directory, and a check that agents left the
// repository's protected files alone.
//
//   node harness.mjs config    [--repo <dir>]                      # the resolved config, as JSON
//   node harness.mjs validate  <kind> <file>                       # check a record against its shape
//   node harness.mjs record    --run-dir <dir> [--capability <name>] [--outcome <word>] [--checkpoint <label>] [--repo <dir>]
//   node harness.mjs protected --run-dir <dir> [--since <label>] [--plan <plan.json>] [--repo <dir>]
//   node harness.mjs changed   --run-dir <dir> --since <label> [--repo <dir>]   # files changed since a checkpoint
//   node harness.mjs restore   --run-dir <dir> --to <label> [--repo <dir>]      # put the files back to a checkpoint
//
// Every capability is OFF until `.masterdevs/harness.json` turns it on, so a repository without that
// file runs the feature loop exactly as before. The one exception is `decisions` (the decision review
// at the plan stop), which is on unless the file sets it to false. Unknown keys are refused: a typo
// would otherwise turn a capability off without a word.
//
//   { "version": 1,
//     "capabilities": { "quality": false, ... },
//     "protected": ["tests/acceptance/**", ".github/workflows/**"] }
//
// `.masterdevs/**` is always protected: an agent must not rewrite the rules it is checked against.
//
// Records are versioned (`schema: "<kind>/1"`). Later capabilities add kinds or optional fields;
// they never change what an existing field means. A record that is missing evidence is never
// reported as passed (see `overallOutcome`).
//
// Exit codes: 0 fine, 1 something needs attention (an invalid record, a protected file changed),
// 2 usage or config error. Output is JSON on stdout; problems are one plain line on stderr.

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { execFileSync, spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// A usage or config mistake: one plain line on stderr and exit 2, never a stack trace.
export class UsageError extends Error {}

// True when node ran this file itself, false when another script imported it. Both sides are real
// paths: the plugin often runs through a symlinked folder, and a plain comparison then never matches,
// so the command would print nothing and exit 0.
export function startedDirectly(metaUrl) {
  try { return !!process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(metaUrl)) } catch { return false }
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

// ── Git ─────────────────────────────────────────────────────────────────────

// Failure-tolerant git. argv, not a shell string: refs and paths come from the repository.
export function git(repo, args, env) {
  try {
    const out = execFileSync('git', args, {
      cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 256 * 1024 * 1024,
      env: env ? { ...process.env, ...env } : process.env,
    })
    return { ok: true, out }
  } catch (e) {
    return { ok: false, out: (e.stdout || '').toString() }
  }
}
export const zsplit = (s) => s.split('\0').filter(Boolean)

// A short, stable mark of a value's content: equal values give equal marks.
export function revOf(v) {
  const s = JSON.stringify(v ?? null)
  let h = 5381
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0
  return h.toString(36)
}

// The worktree as one hash: tracked and untracked (not ignored) files, staged or not. It goes
// through a throwaway index, so the real index and the files are left exactly as they were.
export function treeFingerprint(repo) {
  const index = path.join(os.tmpdir(), `masterdevs-index-${process.pid}-${Date.now()}`)
  try {
    const env = { GIT_INDEX_FILE: index }
    if (!git(repo, ['add', '-A'], env).ok) return null
    const r = git(repo, ['write-tree'], env)
    return r.ok ? r.out.trim() : null
  } finally {
    fs.rmSync(index, { force: true })
  }
}

const fingerprintNow = (repo) => {
  const now = treeFingerprint(repo)
  if (!now) throw new UsageError('cannot fingerprint the worktree')
  return now
}

// ── Globs ───────────────────────────────────────────────────────────────────

function globToRegExp(glob) {
  let re = ''
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]
    if (c === '*') {
      if (glob[i + 1] === '*') {
        // `**/` is zero or more whole directories, so `src/**/*.ts` also matches `src/a.ts`.
        if (glob[i + 2] === '/') { re += '(?:.*/)?'; i += 2 } else { re += '.*'; i += 1 }
      } else re += '[^/]*'
    } else if (c === '?') re += '[^/]'
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${re}$`)
}

// A pattern without "/" matches the basename, the way .gitignore and most linters read `*.js`.
export function globMatch(pattern, filePath) {
  const p = pattern.replace(/^\.?\//, '')
  const target = p.includes('/') ? filePath : path.posix.basename(filePath)
  return globToRegExp(p).test(target)
}

// ── Scope ───────────────────────────────────────────────────────────────────

const DEFAULT_BRANCH_CANDIDATES = ['origin/HEAD', 'origin/main', 'origin/master', 'main', 'master']

export function resolveBase(repo, explicit) {
  const isCommit = (ref) => !ref.startsWith('-') && git(repo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).ok
  const hasHead = isCommit('HEAD')
  if (explicit) {
    if (!isCommit(explicit)) throw new UsageError(`--base ${explicit} is not a commit in this repository`)
    if (!hasHead) throw new UsageError('--base needs at least one commit on the current branch')
    if (!git(repo, ['merge-base', explicit, 'HEAD']).ok) {
      throw new UsageError(`--base ${explicit} shares no history with HEAD`)
    }
    return { base: explicit, note: '' }
  }
  if (!hasHead) return { base: null, note: 'no commits yet, so only staged and untracked files are in scope' }
  for (const ref of DEFAULT_BRANCH_CANDIDATES) {
    if (isCommit(ref) && git(repo, ['merge-base', ref, 'HEAD']).ok) return { base: ref, note: '' }
  }
  return {
    base: 'HEAD',
    note: `no default branch found (tried ${DEFAULT_BRANCH_CANDIDATES.join(', ')}), so only uncommitted work is in scope`,
  }
}

// lstat, not stat: a symlink can point outside the repository, and nothing here should read or
// hand a tool a file the repository does not own. Deleted paths drop out here too.
const isRegularFile = (repo, rel) => {
  try { return fs.lstatSync(path.join(repo, rel)).isFile() } catch { return false }
}

export function scopeFiles(repo, scope, base) {
  const names = []
  if (scope === 'all') {
    names.push(...zsplit(git(repo, ['ls-files', '-z']).out))
  } else {
    // Whole files, not changed lines: a formatter or type checker reasons about the file, and a
    // function edited on one line is still a function a reviewer has to read in full.
    if (base && base !== 'HEAD') names.push(...zsplit(git(repo, ['diff', '--name-only', '-z', `${base}...HEAD`]).out))
    names.push(...zsplit(git(repo, ['diff', '--name-only', '-z', '--cached']).out))
    names.push(...zsplit(git(repo, ['diff', '--name-only', '-z']).out))
    names.push(...zsplit(git(repo, ['ls-files', '-z', '--others', '--exclude-standard']).out))
  }
  return [...new Set(names)].filter((f) => isRegularFile(repo, f)).sort()
}

// ── Config ──────────────────────────────────────────────────────────────────

export const CONFIG_REL = path.join('.masterdevs', 'harness.json')
// One flag per optional capability, named for what it adds. All off by default, except those in ON_BY_DEFAULT.
export const CAPABILITIES = ['quality', 'patterns', 'fitness', 'decisions', 'structure', 'conformance', 'maintenance']
// The decision review only adds a list of choices to the plan stop that already exists, so it is on everywhere.
export const ON_BY_DEFAULT = ['decisions']
const ALWAYS_PROTECTED = ['.masterdevs/**']
const CONFIG_KEYS = new Set(['version', 'capabilities', 'protected'])

export function validateConfig(raw) {
  const bad = (msg) => { throw new UsageError(`${CONFIG_REL}: ${msg}`) }
  if (!isObj(raw)) bad('must be a JSON object')
  for (const k of Object.keys(raw)) if (!CONFIG_KEYS.has(k)) bad(`unknown key "${k}" (expected ${[...CONFIG_KEYS].join(', ')})`)
  if (raw.version !== undefined && raw.version !== 1) bad(`"version" must be 1, not ${JSON.stringify(raw.version)}`)
  const caps = raw.capabilities === undefined ? {} : raw.capabilities
  if (!isObj(caps)) bad('"capabilities" must be an object')
  for (const [k, v] of Object.entries(caps)) {
    if (!CAPABILITIES.includes(k)) bad(`capabilities has unknown key "${k}" (expected ${CAPABILITIES.join(', ')})`)
    if (typeof v !== 'boolean') bad(`capabilities.${k} must be true or false`)
  }
  const prot = raw.protected === undefined ? [] : raw.protected
  if (!Array.isArray(prot) || prot.some((g) => typeof g !== 'string' || !g.trim())) {
    bad('"protected" must be an array of globs')
  }
  return {
    version: 1,
    capabilities: Object.fromEntries(CAPABILITIES.map((c) => [c, caps[c] ?? ON_BY_DEFAULT.includes(c)])),
    protected: [...new Set([...ALWAYS_PROTECTED, ...prot])],
  }
}

// Absent file = every capability at its default (only ON_BY_DEFAULT on). That is the default, not an error.
export function loadConfig(repo) {
  const file = path.join(repo, CONFIG_REL)
  if (!fs.existsSync(file)) return validateConfig({})
  let raw
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')) } catch (e) {
    throw new UsageError(`${CONFIG_REL} is not valid JSON: ${e.message}`)
  }
  return validateConfig(raw)
}

// ── Records ─────────────────────────────────────────────────────────────────

// Each record kind lists its fields: a type, whether it is required, and the allowed values where
// the set is closed. Kinds are added here as later capabilities need them.
const OUTCOMES = ['passed', 'failed', 'skipped', 'unavailable', 'uncertain', 'error']
const STATUSES = ['running', 'awaiting-approval', 'completed', 'needs-attention', 'blocked', 'cancelled', 'failed']
// observe: record only · advisory: report · new: no new violations · worsening: no file gets worse · enforce: none at all
export const RULE_MODES = ['observe', 'advisory', 'new', 'worsening', 'enforce']
export const PATTERN_STATUSES = ['discovered', 'proposed', 'approved', 'experimental', 'deprecated', 'rejected', 'superseded']
export const CONTRACTS = {
  evidence: {
    source: { type: 'string', required: true, oneOf: ['code', 'test', 'command', 'schema', 'doc', 'runtime', 'review'] },
    revision: { type: 'string', required: true },
    path: { type: 'string' }, symbol: { type: 'string' }, range: { type: 'string' }, testId: { type: 'string' },
    observation: { type: 'string', required: true },
    provenance: { type: 'string', required: true },
    confidence: { type: 'string', required: true, oneOf: ['high', 'medium', 'low'] },
  },
  verification: {
    check: { type: 'string', required: true },
    checkVersion: { type: 'string' },
    revision: { type: 'string', required: true },
    outcome: { type: 'string', required: true, oneOf: OUTCOMES },
    command: { type: 'string' },
    evidence: { type: 'array', of: 'evidence' },
    baseline: { type: 'string', oneOf: ['new', 'preexisting', 'resolved', 'unchanged'] },
    mandatory: { type: 'boolean' },
  },
  execution: {
    id: { type: 'string', required: true },
    capability: { type: 'string', required: true },
    base: { type: 'string', required: true },
    head: { type: 'string' },
    configVersion: { type: 'number', required: true },
    status: { type: 'string', required: true, oneOf: STATUSES },
    outcome: { type: 'string' },
    budgets: { type: 'object' },
    checkpoints: { type: 'array', required: true },
    evidence: { type: 'array', of: 'evidence' },
    startedAt: { type: 'string', required: true },
    updatedAt: { type: 'string', required: true },
    cost: { type: 'object' },
  },
  // An approved way to solve a recurring problem in one repository (`scripts/patterns.mjs`).
  pattern: {
    id: { type: 'string', required: true },
    version: { type: 'number', required: true },
    name: { type: 'string', required: true },
    category: { type: 'string', required: true },
    status: { type: 'string', required: true, oneOf: PATTERN_STATUSES },
    scope: { type: 'array' },
    problem: { type: 'string', required: true },
    appliesWhen: { type: 'array' }, notWhen: { type: 'array' },
    rationale: { type: 'string' },
    constraints: { type: 'array', required: true },
    variations: { type: 'array' }, prohibited: { type: 'array' },
    alternatives: { type: 'array' },   // the competing approaches discovery found, and why this one
    references: { type: 'array' },
    tradeoffs: { type: 'string' },
    related: { type: 'array' }, conflicts: { type: 'array' },
    owner: { type: 'string', required: true },
    history: { type: 'array', required: true },
    replacedBy: { type: 'string' },
  },
  // An executable check of one engineering rule, run by the repository's own tool (`scripts/fitness.mjs`).
  // Its authority, owner and exceptions come from the approved pattern that names it in a constraint.
  rule: {
    id: { type: 'string', required: true },
    version: { type: 'number', required: true },
    name: { type: 'string', required: true },
    category: { type: 'string', required: true },
    severity: { type: 'string', required: true, oneOf: ['critical', 'high', 'medium', 'low'] },
    mode: { type: 'string', required: true, oneOf: RULE_MODES },
    scope: { type: 'array' },
    command: { type: 'string', required: true },
    adapter: { type: 'string', oneOf: ['exit', 'lines'] },
    linePattern: { type: 'string' },
    remediation: { type: 'string', required: true },
    rationale: { type: 'string' },
    examples: { type: 'object' },
    timeoutSeconds: { type: 'number' },
  },
  // The review state of one engineering decision in a plan (`scripts/decisions.mjs`). The question and its
  // options live in plan.json; this is who decided what, against which revision.
  decision: {
    id: { type: 'string', required: true },
    rev: { type: 'string', required: true },
    state: { type: 'string', required: true, oneOf: ['proposed', 'reviewing', 'approved', 'rejected', 'delegated', 'deferred', 'stale', 'superseded'] },
    option: { type: 'string' },
    constraints: { type: 'array' },
    by: { type: 'string' },
    at: { type: 'string' },
    history: { type: 'array', required: true },
  },
  // One of the repository's own structure extractors (`scripts/structure.mjs`): a command that writes the
  // parts, links and limits it found in one revision as JSON to `{out}`.
  extractor: {
    id: { type: 'string', required: true },
    command: { type: 'string', required: true },
    covers: { type: 'array', required: true },
    links: { type: 'array' },
    timeoutSeconds: { type: 'number' },
  },
  // One revision's structure from every extractor; `extractors` says which ran and how each ended.
  snapshot: {
    revision: { type: 'string', required: true },
    config: { type: 'string', required: true },
    extractors: { type: 'array', required: true },
    entities: { type: 'array', required: true },
    relations: { type: 'array', required: true },
    limitations: { type: 'array', required: true },
  },
  // One part of the approved design, as `scripts/conformance.mjs` checks it: where it came from, what must and
  // must not be there, what may differ, and how it is checked.
  requirement: {
    id: { type: 'string', required: true },
    source: { type: 'object', required: true },
    category: { type: 'string', required: true },
    scope: { type: 'array', required: true },
    mandatory: { type: 'boolean', required: true },
    prohibits: { type: 'array', required: true },
    verify: { type: 'object', required: true },
    exceptions: { type: 'array', required: true },
  },
  // One conformance result, bound to the design revision and the code tree it judged.
  conformance: {
    at: { type: 'string', required: true },
    outcome: { type: 'string', required: true, oneOf: ['conforms', 'deviates', 'insufficient'] },
    design: { type: 'object', required: true },
    head: { type: 'object', required: true },
    counts: { type: 'object', required: true },
    results: { type: 'array', required: true },
    unexpected: { type: 'array', required: true },
    conflicts: { type: 'array', required: true },
    gaps: { type: 'array', required: true },
    needsYou: { type: 'array', required: true },
  },
  // A person's permission to depart from one version of a pattern, in one place, until a date.
  // One item of accumulated debt in the maintenance inventory, with what people and runs did with it.
  debt: {
    id: { type: 'string', required: true },
    category: { type: 'string', required: true },
    rootCause: { type: 'string', required: true },
    files: { type: 'array', required: true },
    severity: { type: 'string', required: true },
    confidence: { type: 'string', required: true },
    effort: { type: 'string', required: true, oneOf: ['small', 'medium', 'large'] },
    risk: { type: 'string', required: true, oneOf: ['low', 'moderate', 'high'] },
    status: { type: 'string', required: true, oneOf: ['open', 'in-progress', 'fixed', 'delivered', 'resolved', 'proposed', 'declined', 'escalated'] },
    recurrences: { type: 'number', required: true },
    attempts: { type: 'number', required: true },
    firstSeen: { type: 'object', required: true },
    lastSeen: { type: 'object', required: true },
    history: { type: 'array', required: true },
  },
  exception: {
    pattern: { type: 'string', required: true },
    version: { type: 'number', required: true },
    scope: { type: 'array', required: true },
    reason: { type: 'string', required: true },
    alternative: { type: 'string', required: true },
    impact: { type: 'string', required: true },
    approver: { type: 'string', required: true },
    granted: { type: 'string', required: true },
    expires: { type: 'string', required: true },
    followUp: { type: 'string' },
  },
}

const typeOf = (v) => (Array.isArray(v) ? 'array' : v === null ? 'null' : typeof v)

// Returns a list of problems; empty means valid. Extra fields are allowed so a newer writer's record
// still reads in an older checker.
export function validate(kind, value, at = kind) {
  const shape = CONTRACTS[kind]
  if (!shape) throw new UsageError(`unknown record kind "${kind}" (expected ${Object.keys(CONTRACTS).join(', ')})`)
  if (!isObj(value)) return [`${at} must be an object`]
  const problems = []
  if (value.schema !== `${kind}/1`) problems.push(`${at}.schema must be "${kind}/1"`)
  for (const [field, rule] of Object.entries(shape)) {
    const v = value[field]
    if (v === undefined) { if (rule.required) problems.push(`${at}.${field} is missing`); continue }
    if (typeOf(v) !== rule.type) { problems.push(`${at}.${field} must be ${rule.type}`); continue }
    if (rule.oneOf && !rule.oneOf.includes(v)) problems.push(`${at}.${field} must be one of ${rule.oneOf.join(', ')}`)
    if (rule.of) v.forEach((item, i) => problems.push(...validate(rule.of, item, `${at}.${field}[${i}]`)))
  }
  return problems
}

// The one rule every capability reports through: "passed" needs at least one check, every mandatory
// check passed, and each passed check carries evidence. Anything missing is said, never assumed.
export function overallOutcome(verifications) {
  const list = Array.isArray(verifications) ? verifications : []
  if (!list.length) return { outcome: 'unavailable', reasons: ['no checks ran'] }
  const reasons = []
  for (const v of list) {
    if (v.mandatory === false) continue
    if (v.outcome !== 'passed') reasons.push(`${v.check}: ${v.outcome}`)
    else if (!Array.isArray(v.evidence) || !v.evidence.length) reasons.push(`${v.check}: passed with no evidence`)
  }
  if (!reasons.length) return { outcome: 'passed', reasons }
  const worst = ['error', 'failed', 'uncertain', 'unavailable', 'skipped']
    .find((o) => list.some((v) => v.mandatory !== false && v.outcome === o))
  return { outcome: worst || 'uncertain', reasons }
}

// ── Running a repository's own tools ────────────────────────────────────────
// Shared by hygiene.mjs and fitness.mjs: a command from the repository's config, run through the shell
// with a time limit, on a file list split so no single command line is too long.

// Most systems allow far longer command lines, but some shells and Windows-adjacent tools choke well
// before the kernel limit. 100 KB is comfortably under every real limit.
const MAX_COMMAND = 100_000
const TAIL_LINES = 40
const TAIL_CHARS = 4000

// Single quotes survive every character but a single quote itself. A name that starts with "-"
// would be read as an option by most tools, so it is pinned to the current directory instead.
export const shellQuote = (f) => `'${(f.startsWith('-') ? `./${f}` : f).replace(/'/g, `'\\''`)}'`

const tail = (text) => {
  let lines = text.replace(/\s+$/, '').split('\n')
  if (lines.length > TAIL_LINES) lines = lines.slice(-TAIL_LINES)
  const t = lines.join('\n')
  return t.length > TAIL_CHARS ? t.slice(-TAIL_CHARS) : t
}

// Async with its own process group: `sh -c` may fork the real tool as a grandchild, and killing only
// the shell would leave the tool running and holding the output pipe open past the timeout.
function runShell(cmd, cwd, timeoutMs) {
  return new Promise((resolve) => {
    let output = ''
    let timedOut = false
    let settled = false
    let hardStop = null
    const take = (d) => {
      output += d
      if (output.length > 64_000) output = output.slice(-32_000)
    }
    let child
    try {
      child = spawn('sh', ['-c', cmd], { cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (e) {
      resolve({ exit: 127, timedOut: false, output: e.message })
      return
    }
    const killGroup = (sig) => { try { process.kill(-child.pid, sig) } catch { /* already gone */ } }
    const finish = (exit) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(hardStop)
      resolve({ exit, timedOut, output })
    }
    const timer = setTimeout(() => {
      timedOut = true
      killGroup('SIGTERM')
      setTimeout(() => killGroup('SIGKILL'), 2000)
      // A process that escaped the group can keep the pipe open forever; stop waiting for it.
      hardStop = setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); finish(null) }, 3000)
    }, Math.max(1, timeoutMs))
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', take)
    child.stderr.on('data', take)
    child.on('error', (e) => { take(`\n${e.message}\n`); finish(127) })
    child.on('close', (code) => finish(timedOut ? null : code ?? 128))
  })
}

// Split the quoted file list so each invocation stays under MAX_COMMAND.
function fileChunks(files, template) {
  const uses = template.split('{files}').length - 1
  const budget = Math.max(1000, MAX_COMMAND - template.length)
  const chunks = []
  let cur = []
  let len = 0
  for (const f of files) {
    const q = shellQuote(f)
    const add = (q.length + 1) * uses
    if (cur.length && len + add > budget) { chunks.push(cur.join(' ')); cur = []; len = 0 }
    cur.push(q)
    len += add
  }
  if (cur.length) chunks.push(cur.join(' '))
  return chunks
}

export async function runCommand(template, files, repo, timeoutSeconds) {
  const invocations = template.includes('{files}')
    ? fileChunks(files, template).map((chunk) => template.split('{files}').join(chunk))
    : [template]
  const deadline = Date.now() + timeoutSeconds * 1000
  let exit = 0
  let timedOut = false
  let output = ''
  for (const cmd of invocations) {
    const r = await runShell(cmd, repo, deadline - Date.now())
    output = (output + r.output).slice(-64_000)
    if (r.timedOut) { timedOut = true; exit = null; break }
    if (r.exit !== 0 && exit === 0) exit = r.exit
  }
  const shown = invocations[0].length > 1000 ? `${invocations[0].slice(0, 1000)}…` : invocations[0]
  const more = invocations.length > 1 ? ` (+${invocations.length - 1} more invocation(s))` : ''
  return { command: shown + more, exit, timedOut, ok: !timedOut && exit === 0, output, outputTail: tail(output) }
}

// ── Execution record ────────────────────────────────────────────────────────

export const EXECUTION_FILE = 'execution.json'

// What the feature loop's `outcome` means for the run as a whole. Anything not proven stays out of
// `completed`: `not-proven` is a run a person still has to look at.
const STATUS_OF_OUTCOME = {
  'awaiting-plan-approval': 'awaiting-approval',
  'needs-clarification': 'needs-attention',
  passed: 'completed',
  'not-proven': 'needs-attention',
  'needs-attention': 'needs-attention',
  blocked: 'blocked',
  error: 'failed',
  cancelled: 'cancelled',
}
export const statusOfOutcome = (outcome) => STATUS_OF_OUTCOME[outcome] || 'needs-attention'
// A finished or cancelled run stays that way. Every other state may go back to running: a run
// resumes after approval, after a person settles a blocker, or after a failed model call.
const FINAL = new Set(['completed', 'cancelled'])

export function updateExecution(prev, { capability, outcome, checkpoint, head, tree, configVersion, now, id }) {
  const rec = prev ? { ...prev, checkpoints: [...prev.checkpoints] } : {
    schema: 'execution/1', id, capability: capability || 'feature', base: head, configVersion,
    status: 'running', checkpoints: [], startedAt: now,
  }
  const status = outcome ? statusOfOutcome(outcome) : 'running'
  if (prev && FINAL.has(prev.status) && status !== prev.status) {
    throw new UsageError(`execution ${prev.id} is ${prev.status}; start a new run directory instead`)
  }
  rec.status = status
  if (outcome) rec.outcome = outcome
  if (checkpoint) rec.checkpoints.push({ label: checkpoint, revision: head, tree, at: now })
  rec.head = head
  rec.updatedAt = now
  return rec
}

// ── Changes since a checkpoint ──────────────────────────────────────────────

// [{status, file}] between two worktree fingerprints: A added, M modified, D deleted, T type changed.
export function changesBetween(repo, fromTree, toTree) {
  const r = git(repo, ['diff-tree', '-r', '--no-renames', '--name-status', '-z', fromTree, toTree])
  if (!r.ok) throw new UsageError(`cannot compare ${fromTree} with ${toTree}`)
  const parts = zsplit(r.out)
  const out = []
  for (let i = 0; i + 1 < parts.length; i += 2) out.push({ status: parts[i], file: parts[i + 1] })
  return out
}

// Files changed between two fingerprints that match a protected glob. A file a plan step names is not
// reported: approving the plan was the authority to change it.
export function protectedChanges(repo, fromTree, toTree, globs, allowed = []) {
  const allow = new Set(allowed)
  return changesBetween(repo, fromTree, toTree).map((c) => c.file)
    .filter((f) => !allow.has(f) && globs.some((g) => globMatch(g, f))).sort()
}

// Puts every file back the way the checkpoint saw it, and removes files created since. Git objects
// hold the checkpoint, so nothing is committed and the branch, HEAD and real index are left alone.
export function restoreTree(repo, tree) {
  const changes = changesBetween(repo, tree, fingerprintNow(repo))
  const index = path.join(os.tmpdir(), `masterdevs-restore-${process.pid}-${Date.now()}`)
  try {
    const env = { GIT_INDEX_FILE: index }
    if (!git(repo, ['read-tree', tree], env).ok) throw new UsageError(`cannot read checkpoint tree ${tree}`)
    const back = changes.filter((c) => c.status !== 'A').map((c) => c.file)
    if (back.length && !git(repo, ['checkout-index', '-f', '--', ...back], env).ok) {
      throw new UsageError('cannot write the checkpoint files back')
    }
    for (const c of changes) if (c.status === 'A') fs.rmSync(path.join(repo, c.file), { force: true })
  } finally {
    fs.rmSync(index, { force: true })
  }
  return changes
}

export function planFiles(plan) {
  return (isObj(plan) && Array.isArray(plan.steps) ? plan.steps : [])
    .flatMap((s) => (Array.isArray(s.files) ? s.files : []))
    .map((f) => String(f).replace(/^\.?\//, '').split(/[\s:]/)[0])
}

// ── Main ────────────────────────────────────────────────────────────────────

const readJsonFile = (file, what) => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch (e) {
    throw new UsageError(`cannot read ${what} ${file}: ${e.code === 'ENOENT' ? 'not found' : e.message}`)
  }
}

function parseArgs(argv) {
  const [command, ...rest] = argv
  const opts = { command, positional: [], repo: process.cwd() }
  const valued = new Set(['--repo', '--run-dir', '--capability', '--outcome', '--checkpoint', '--since', '--plan', '--to'])
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]
    if (valued.has(a)) {
      const v = rest[i + 1]
      if (v === undefined || v.startsWith('--')) throw new UsageError(`${a} needs a value`)
      opts[a.slice(2).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = v
      i++
    } else if (a.startsWith('--')) throw new UsageError(`unknown argument ${a}`)
    else opts.positional.push(a)
  }
  return opts
}

// The named checkpoint, or the first one when no name is given.
function checkpointOf(runDir, label, command) {
  if (!runDir) throw new UsageError(`${command} needs --run-dir`)
  const rec = readJsonFile(path.join(runDir, EXECUTION_FILE), 'execution record')
  const found = label ? rec.checkpoints.find((c) => c.label === label) : rec.checkpoints[0]
  if (!found || !found.tree) throw new UsageError(`no checkpoint ${label ? `"${label}" ` : ''}with a fingerprint in ${EXECUTION_FILE}`)
  return found
}

// The tree a checkpoint saw, so a later step can compare against it.
export const checkpointTree = (runDir, label) => checkpointOf(runDir, label, 'structure').tree

// Every file added, edited or deleted since a checkpoint, uncommitted work included.
export function changedSince(repo, runDir, label) {
  const since = checkpointOf(runDir, label, 'changed')
  return { since: since.label, changes: changesBetween(repo, since.tree, fingerprintNow(repo)) }
}

function run(opts) {
  const repo = path.resolve(opts.repo)
  const config = loadConfig(repo)
  switch (opts.command) {
    case 'config':
      return { code: 0, out: config }
    case 'validate': {
      const [kind, file] = opts.positional
      if (!kind || !file) throw new UsageError('usage: harness.mjs validate <kind> <file>')
      const problems = validate(kind, readJsonFile(file, 'record'))
      return { code: problems.length ? 1 : 0, out: { valid: !problems.length, problems } }
    }
    case 'record': {
      if (!opts.runDir) throw new UsageError('record needs --run-dir')
      const file = path.join(opts.runDir, EXECUTION_FILE)
      const prev = fs.existsSync(file) ? readJsonFile(file, 'execution record') : null
      const head = git(repo, ['rev-parse', 'HEAD']).out.trim() || 'none'
      const rec = updateExecution(prev, {
        capability: opts.capability, outcome: opts.outcome, checkpoint: opts.checkpoint, head,
        tree: opts.checkpoint ? treeFingerprint(repo) : undefined, configVersion: config.version,
        now: new Date().toISOString(), id: path.basename(path.resolve(opts.runDir)),
      })
      fs.mkdirSync(opts.runDir, { recursive: true })
      fs.writeFileSync(file, JSON.stringify(rec, null, 2) + '\n')
      return { code: 0, out: { status: rec.status, checkpoints: rec.checkpoints.map((c) => c.label) } }
    }
    case 'protected': {
      const since = checkpointOf(opts.runDir, opts.since, 'protected')
      const allowed = opts.plan ? planFiles(readJsonFile(opts.plan, 'plan')) : []
      const changed = protectedChanges(repo, since.tree, fingerprintNow(repo), config.protected, allowed)
      return { code: changed.length ? 1 : 0, out: { since: since.label, protected: config.protected, changed } }
    }
    case 'changed':
      if (!opts.since) throw new UsageError('changed needs --since <label>')
      return { code: 0, out: changedSince(repo, opts.runDir, opts.since) }
    case 'restore': {
      if (!opts.to) throw new UsageError('restore needs --to <label>')
      const to = checkpointOf(opts.runDir, opts.to, 'restore')
      return { code: 0, out: { restored: to.label, undone: restoreTree(repo, to.tree) } }
    }
    default:
      throw new UsageError('usage: harness.mjs config|validate|record|protected|changed|restore [options] (see the header of this file)')
  }
}

const invokedDirectly = startedDirectly(import.meta.url)
if (invokedDirectly) {
  try {
    const { code, out } = run(parseArgs(process.argv.slice(2)))
    process.stdout.write(JSON.stringify(out) + '\n')
    process.exit(code)
  } catch (e) {
    if (!(e instanceof UsageError)) throw e
    process.stderr.write(`harness: ${e.message}\n`)
    process.exit(2)
  }
}
