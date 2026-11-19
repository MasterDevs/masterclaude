#!/usr/bin/env node
// Run the repository's OWN hygiene tools on what a change touched, and point reviewers at the
// functions that actually need reading.
//
// An agent that "cleans up" code by hand drifts: it reformats in a style nobody configured, renames
// things, and — worst — quietly loosens a test until it passes. This script never makes those calls.
// It only runs the lint / format / type / complexity commands the repository already trusts, applies
// only those tools' own automatic fixes when asked, and reports what they said. Business logic and
// test intent stay with the human or the reviewing agent.
//
//   node hygiene.mjs                          # changed files vs the default branch, human report
//   node hygiene.mjs --json                   # machine-readable, for a skill to summarize
//   node hygiene.mjs --fix                    # run each tool's own fixer, then re-check
//   node hygiene.mjs --scope all              # every tracked file instead of the branch's changes
//   node hygiene.mjs --discover               # list candidate tools found in well-known files
//
// Flags: --repo <dir>  --scope changed|all  --base <ref>  --fix  --discover  --json  --out <file>
//        --seed <text>
//
// Tools live in `.masterdevs/hygiene.json` at the repo root:
//
//   { "tools": [
//       { "label": "lint", "kind": "lint", "check": "npx eslint {files}",
//         "fix": "npx eslint --fix {files}", "match": ["*.js", "src/**/*.ts"], "timeoutSeconds": 120 }
//     ],
//     "thresholds": { "complexity": 10, "functionLines": 60, "lineLength": 120 } }
//
// Without that file NOTHING is run: guessing at commands in someone else's repository can rewrite
// files with a formatter they do not use. Instead the script lists candidates it found, and a human
// copies the ones they trust into the config.
//
// The built-in measures (function length, an ESTIMATED cyclomatic complexity, long lines) always run.
// They are a screening number, not a linter verdict: they exist so a reviewer reads the few functions
// over a threshold plus a small reproducible sample, instead of every function or none.
//
// Exit codes: 0 all clear, 1 something needs attention, 2 usage or config error.

import fs from 'node:fs'
import path from 'node:path'
import { execFileSync, spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const DEFAULTS = { complexity: 10, functionLines: 60, lineLength: 120 }
const KINDS = ['lint', 'format', 'types', 'complexity', 'other']
const TOOL_KEYS = new Set(['label', 'kind', 'check', 'fix', 'match', 'timeoutSeconds'])
// Most systems allow far longer command lines, but some shells and Windows-adjacent tools choke well
// before the kernel limit. 100 KB is comfortably under every real limit.
const MAX_COMMAND = 100_000
const MAX_FILE_BYTES = 1024 * 1024
const TAIL_LINES = 40
const TAIL_CHARS = 4000
const LONG_LINES_PER_FILE = 20

// A usage or config mistake: one plain line on stderr and exit 2, never a stack trace.
class UsageError extends Error {}

// ── Small helpers ──────────────────────────────────────────────────────────

// Failure-tolerant git. argv, not a shell string: refs and paths come from the repository.
function git(repo, args) {
  try {
    const out = execFileSync('git', args, {
      cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 256 * 1024 * 1024,
    })
    return { ok: true, out }
  } catch (e) {
    return { ok: false, out: (e.stdout || '').toString() }
  }
}
const zsplit = (s) => s.split('\0').filter(Boolean)

// Single quotes survive every character but a single quote itself. A name that starts with "-"
// would be read as an option by most tools, so it is pinned to the current directory instead.
const shellQuote = (f) => `'${(f.startsWith('-') ? `./${f}` : f).replace(/'/g, `'\\''`)}'`

const tail = (text) => {
  let lines = text.replace(/\s+$/, '').split('\n')
  if (lines.length > TAIL_LINES) lines = lines.slice(-TAIL_LINES)
  const t = lines.join('\n')
  return t.length > TAIL_CHARS ? t.slice(-TAIL_CHARS) : t
}

const readJson = (file) => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}
const readText = (file) => {
  try { return fs.readFileSync(file, 'utf8') } catch { return null }
}

// FNV-1a: tiny, stable across Node versions, good enough to seed a sample.
function hash32(text) {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h >>> 0
}

// mulberry32: a seeded PRNG, so the same change always samples the same functions. Math.random would
// hand a re-run a different sample and make "did the reviewer read it?" unanswerable.
function prng(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// ── Globs ──────────────────────────────────────────────────────────────────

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

// ── Scope ──────────────────────────────────────────────────────────────────

const DEFAULT_BRANCH_CANDIDATES = ['origin/HEAD', 'origin/main', 'origin/master', 'main', 'master']

function resolveBase(repo, explicit) {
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

function scopeFiles(repo, scope, base) {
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

// ── Config ─────────────────────────────────────────────────────────────────

const CONFIG_REL = path.join('.masterdevs', 'hygiene.json')

function validateConfig(raw) {
  const bad = (msg) => { throw new UsageError(`${CONFIG_REL}: ${msg}`) }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) bad('must be a JSON object')
  const tools = raw.tools === undefined ? [] : raw.tools
  if (!Array.isArray(tools)) bad('"tools" must be an array')
  const out = tools.map((t, i) => {
    const at = `tools[${i}]`
    if (!t || typeof t !== 'object' || Array.isArray(t)) bad(`${at} must be an object`)
    // Unknown keys are refused: a typo like "matches" would otherwise silently run on every file.
    for (const k of Object.keys(t)) if (!TOOL_KEYS.has(k)) bad(`${at} has unknown key "${k}"`)
    if (typeof t.check !== 'string' || !t.check.trim()) bad(`${at}.check must be a non-empty string`)
    if (t.label !== undefined && (typeof t.label !== 'string' || !t.label.trim())) bad(`${at}.label must be a non-empty string`)
    if (t.kind !== undefined && !KINDS.includes(t.kind)) bad(`${at}.kind must be one of ${KINDS.join(', ')}`)
    if (t.fix !== undefined && (typeof t.fix !== 'string' || !t.fix.trim())) bad(`${at}.fix must be a non-empty string`)
    let match = t.match
    if (typeof match === 'string') match = [match]
    if (match !== undefined && (!Array.isArray(match) || !match.length || match.some((m) => typeof m !== 'string' || !m))) {
      bad(`${at}.match must be a glob or a non-empty array of globs`)
    }
    if (t.timeoutSeconds !== undefined && !(typeof t.timeoutSeconds === 'number' && t.timeoutSeconds > 0)) {
      bad(`${at}.timeoutSeconds must be a positive number`)
    }
    return {
      label: t.label || t.check.split(/\s+/)[0],
      kind: t.kind || 'other',
      check: t.check,
      fix: t.fix || null,
      match: match || null,
      timeoutSeconds: t.timeoutSeconds || 120,
    }
  })
  const thresholds = raw.thresholds === undefined ? {} : raw.thresholds
  if (!thresholds || typeof thresholds !== 'object' || Array.isArray(thresholds)) bad('"thresholds" must be an object')
  for (const [k, v] of Object.entries(thresholds)) {
    if (!(k in DEFAULTS)) bad(`thresholds has unknown key "${k}" (expected ${Object.keys(DEFAULTS).join(', ')})`)
    if (!(typeof v === 'number' && v > 0)) bad(`thresholds.${k} must be a positive number`)
  }
  return { tools: out, thresholds }
}

function loadConfig(repo) {
  const file = path.join(repo, CONFIG_REL)
  if (!fs.existsSync(file)) return null
  let raw
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')) } catch (e) {
    throw new UsageError(`${CONFIG_REL} is not valid JSON: ${e.message}`)
  }
  return validateConfig(raw)
}

// ── Thresholds ─────────────────────────────────────────────────────────────

// ESLint rule values: a bare number is a SEVERITY (2 = "error"), not a limit, so only the array
// forms carry a threshold: ["error", 10] or ["error", { max: 10 }].
const eslintLimit = (rule, key) => {
  if (!Array.isArray(rule) || rule[0] === 'off' || rule[0] === 0) return null
  if (typeof rule[1] === 'number') return rule[1]
  if (rule[1] && typeof rule[1][key] === 'number') return rule[1][key]
  return null
}

// A TOML value by key under sections whose name starts with one of `prefixes`. Not a TOML parser —
// just enough to find `line-length = 100` without a dependency.
function tomlValue(text, prefixes, key) {
  let section = ''
  for (const line of text.split('\n')) {
    const head = line.match(/^\s*\[\s*([^\]]+?)\s*\]/)
    if (head) { section = head[1]; continue }
    if (!prefixes.some((p) => section === p || section.startsWith(`${p}.`))) continue
    const m = line.match(new RegExp(`^\\s*${key}\\s*=\\s*(\\d+)`))
    if (m) return Number(m[1])
  }
  return null
}

function repositoryThresholds(repoDir) {
  const found = {}
  const take = (key, value, file) => {
    if (found[key] === undefined && typeof value === 'number' && value > 0) found[key] = { value, from: `repository:${file}` }
  }

  const editorconfig = readText(path.join(repoDir, '.editorconfig'))
  if (editorconfig) {
    // Prefer the catch-all section; fall back to the first numeric value anywhere.
    let section = ''
    let any = null
    let star = null
    for (const line of editorconfig.split('\n')) {
      const head = line.match(/^\s*\[(.+)\]\s*$/)
      if (head) { section = head[1]; continue }
      const m = line.match(/^\s*max_line_length\s*=\s*(\d+)/)
      if (m) {
        if (any === null) any = Number(m[1])
        if (section === '*' && star === null) star = Number(m[1])
      }
    }
    take('lineLength', star ?? any, '.editorconfig')
  }

  const pkg = readJson(path.join(repoDir, 'package.json'))
  for (const name of ['.prettierrc', '.prettierrc.json', '.prettierrc.json5', '.prettierrc.yaml', '.prettierrc.yml', '.prettierrc.toml']) {
    const text = readText(path.join(repoDir, name))
    const m = text && text.match(/["']?printWidth["']?\s*[:=]\s*(\d+)/)
    if (m) take('lineLength', Number(m[1]), name)
  }
  if (pkg && pkg.prettier && typeof pkg.prettier === 'object') take('lineLength', pkg.prettier.printWidth, 'package.json')

  const pyproject = readText(path.join(repoDir, 'pyproject.toml'))
  if (pyproject) take('lineLength', tomlValue(pyproject, ['tool.ruff', 'tool.black'], 'line-length'), 'pyproject.toml')
  for (const name of ['ruff.toml', '.ruff.toml']) {
    const text = readText(path.join(repoDir, name))
    const m = text && text.match(/^\s*line-length\s*=\s*(\d+)/m)
    if (m) take('lineLength', Number(m[1]), name)
  }

  const eslintSources = [['.eslintrc.json', readJson(path.join(repoDir, '.eslintrc.json'))],
    ['.eslintrc', readJson(path.join(repoDir, '.eslintrc'))],
    ['package.json', pkg && pkg.eslintConfig]]
  for (const [file, cfg] of eslintSources) {
    const rules = cfg && cfg.rules
    if (!rules || typeof rules !== 'object') continue
    take('complexity', eslintLimit(rules.complexity, 'max'), file)
    take('functionLines', eslintLimit(rules['max-lines-per-function'], 'max'), file)
    take('lineLength', eslintLimit(rules['max-len'], 'code'), file)
  }
  return found
}

// Config wins, then the repository's own settings, then defaults — and each says where it came from,
// so a reader can tell "the team chose 100" from "nobody chose anything".
export function resolveThresholds(configThresholds = {}, repoDir = null) {
  const repoFound = repoDir ? repositoryThresholds(repoDir) : {}
  const out = {}
  for (const key of Object.keys(DEFAULTS)) {
    if (configThresholds && typeof configThresholds[key] === 'number') out[key] = { value: configThresholds[key], from: 'config' }
    else if (repoFound[key]) out[key] = repoFound[key]
    else out[key] = { value: DEFAULTS[key], from: 'default' }
  }
  return out
}

// ── Discovery ──────────────────────────────────────────────────────────────

const SCRIPT_KINDS = { lint: 'lint', format: 'format', fmt: 'format', typecheck: 'types', 'type-check': 'types', check: 'other' }

export function discover(repoDir) {
  const found = []
  const add = (c) => found.push(Object.fromEntries(Object.entries(c).filter(([, v]) => v != null)))
  const exists = (name) => fs.existsSync(path.join(repoDir, name))

  const pkg = readJson(path.join(repoDir, 'package.json'))
  if (pkg && pkg.scripts && typeof pkg.scripts === 'object') {
    const run = exists('pnpm-lock.yaml') ? 'pnpm run' : exists('yarn.lock') ? 'yarn run'
      : exists('bun.lockb') || exists('bun.lock') ? 'bun run' : 'npm run'
    for (const [name, kind] of Object.entries(SCRIPT_KINDS)) {
      if (typeof pkg.scripts[name] !== 'string') continue
      // A `format` script usually WRITES. When a `:check` variant exists, that is the check and the
      // writer becomes the fixer.
      const checkScript = pkg.scripts[`${name}:check`] ? `${name}:check` : name
      const fixScript = pkg.scripts[`${name}:fix`] ? `${name}:fix` : checkScript !== name ? name : null
      add({ label: name, kind, check: `${run} ${checkScript}`, fix: fixScript && `${run} ${fixScript}`, source: 'package.json' })
    }
  }

  const pyproject = readText(path.join(repoDir, 'pyproject.toml')) || ''
  const pyRun = exists('uv.lock') ? 'uv run ' : exists('poetry.lock') ? 'poetry run ' : ''
  const hasSection = (name) => new RegExp(`^\\s*\\[\\s*tool\\.${name}(\\.[^\\]]*)?\\s*\\]`, 'm').test(pyproject)
  const ruffFile = ['ruff.toml', '.ruff.toml'].find(exists)
  if (hasSection('ruff') || ruffFile) {
    const source = hasSection('ruff') ? 'pyproject.toml' : ruffFile
    add({ label: 'ruff', kind: 'lint', check: `${pyRun}ruff check {files}`, fix: `${pyRun}ruff check --fix {files}`, match: ['*.py', '*.pyi'], source })
    if (hasSection('ruff\\.format')) {
      add({ label: 'ruff format', kind: 'format', check: `${pyRun}ruff format --check {files}`, fix: `${pyRun}ruff format {files}`, match: ['*.py', '*.pyi'], source })
    }
  }
  if (hasSection('black')) {
    add({ label: 'black', kind: 'format', check: `${pyRun}black --check {files}`, fix: `${pyRun}black {files}`, match: ['*.py', '*.pyi'], source: 'pyproject.toml' })
  }
  if (hasSection('mypy') || exists('mypy.ini')) {
    add({ label: 'mypy', kind: 'types', check: `${pyRun}mypy {files}`, match: ['*.py', '*.pyi'], source: hasSection('mypy') ? 'pyproject.toml' : 'mypy.ini' })
  }
  if (hasSection('pyright') || exists('pyrightconfig.json')) {
    add({ label: 'pyright', kind: 'types', check: `${pyRun}pyright {files}`, match: ['*.py', '*.pyi'], source: hasSection('pyright') ? 'pyproject.toml' : 'pyrightconfig.json' })
  }

  const preCommit = ['.pre-commit-config.yaml', '.pre-commit-config.yml'].find(exists)
  if (preCommit) add({ label: 'pre-commit', kind: 'other', check: 'pre-commit run --files {files}', source: preCommit })

  const makefile = ['Makefile', 'makefile', 'GNUmakefile'].find(exists)
  if (makefile) {
    const text = readText(path.join(repoDir, makefile)) || ''
    for (const target of ['lint', 'fmt', 'format', 'typecheck']) {
      if (new RegExp(`^${target}\\s*:(?!=)`, 'm').test(text)) {
        add({ label: `make ${target}`, kind: SCRIPT_KINDS[target], check: `make ${target}`, source: makefile })
      }
    }
  }

  if (exists('go.mod')) {
    // `gofmt -l` exits 0 even when it lists files, so the list itself has to become the verdict.
    add({ label: 'gofmt', kind: 'format', check: 'test -z "$(gofmt -l {files} | tee /dev/stderr)"', fix: 'gofmt -w {files}', match: ['*.go'], source: 'go.mod' })
    add({ label: 'go vet', kind: 'lint', check: 'go vet ./...', source: 'go.mod' })
  }
  if (exists('Cargo.toml')) {
    add({ label: 'cargo fmt', kind: 'format', check: 'cargo fmt --check', fix: 'cargo fmt', source: 'Cargo.toml' })
    add({ label: 'cargo clippy', kind: 'lint', check: 'cargo clippy --all-targets -- -D warnings', source: 'Cargo.toml' })
  }
  return found
}

// ── Running tools ──────────────────────────────────────────────────────────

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

async function runCommand(template, files, repo, timeoutSeconds) {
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
  return { command: shown + more, exit, timedOut, ok: !timedOut && exit === 0, outputTail: tail(output) }
}

function toolFiles(tool, files) {
  return tool.match ? files.filter((f) => tool.match.some((m) => globMatch(m, f))) : files
}

// A tool is skipped when it would have nothing to look at: a `match` with no hit, or a `{files}`
// command with no in-scope files at all.
function skipReason(tool, files) {
  const mine = toolFiles(tool, files)
  if (tool.match && !mine.length) return 'no matching files in scope'
  if (!tool.match && tool.check.includes('{files}') && !mine.length) return 'no files in scope'
  return null
}

// ── Source measures ────────────────────────────────────────────────────────

const SKIP_SEGMENTS = new Set(['node_modules', 'dist', 'build', 'vendor', 'third_party', 'generated',
  '__generated__', '.venv', 'venv', '__pycache__', 'coverage', '.next', '.git'])
const LOCKFILES = new Set(['package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lockb',
  'bun.lock', 'Cargo.lock', 'poetry.lock', 'uv.lock', 'Pipfile.lock', 'Gemfile.lock', 'composer.lock', 'go.sum'])

// Quoting and comment rules per family. `single`: 'string' for languages where '…' is a string,
// 'char' where it is only a char literal (Rust lifetimes like 'a must not swallow the rest of a line).
const FAMILIES = {
  js: { line: ['//'], block: true, single: 'string', backtick: true, decisions: 'brace' },
  c: { line: ['//'], block: true, single: 'char', backtick: false, decisions: 'brace' },
  go: { line: ['//'], block: true, single: 'char', backtick: true, decisions: 'brace' },
  rust: { line: ['//'], block: true, single: 'char', backtick: false, multilineDouble: true, decisions: 'brace' },
  php: { line: ['//', '#'], block: true, single: 'string', backtick: false, decisions: 'brace' },
  sh: { line: ['#'], block: false, single: 'string', backtick: true, hashNeedsSpace: true, decisions: 'brace' },
  perl: { line: ['#'], block: false, single: 'string', backtick: false, hashNeedsSpace: true, decisions: 'brace' },
  r: { line: ['#'], block: false, single: 'string', backtick: true, decisions: 'brace' },
  python: { line: ['#'], block: false, single: 'string', backtick: false, tripleSingle: true, indent: 'def', decisions: 'python' },
  ruby: { line: ['#'], block: false, single: 'string', backtick: true, indent: 'def', decisions: 'ruby' },
}
const EXTENSIONS = {
  js: ['js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'mts', 'cts', 'vue', 'svelte', 'dart', 'groovy', 'gradle'],
  c: ['c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'hh', 'java', 'kt', 'kts', 'scala', 'swift', 'cs', 'm', 'mm'],
  go: ['go'], rust: ['rs'], php: ['php'], sh: ['sh', 'bash', 'zsh'], perl: ['pl', 'pm'], r: ['r', 'R'],
  python: ['py', 'pyi'], ruby: ['rb'],
}
const EXT_FAMILY = Object.fromEntries(Object.entries(EXTENSIONS).flatMap(([fam, exts]) => exts.map((e) => [e, fam])))

const DECISIONS = {
  brace: /\b(?:if|for|foreach|while|case|catch)\b|&&|\|\||(?<=\s)\?(?=\s)/g,
  python: /\b(?:if|elif|for|while|case|except|and|or)\b/g,
  ruby: /\b(?:if|elsif|unless|for|while|until|when|rescue|and|or)\b|&&|\|\||(?<=\s)\?(?=\s)/g,
}

function familyFor(filePath, text) {
  const base = path.posix.basename(filePath)
  const ext = base.includes('.') ? base.slice(base.lastIndexOf('.') + 1) : ''
  if (EXT_FAMILY[ext]) return FAMILIES[EXT_FAMILY[ext]]
  // Extensionless scripts are common in bin/ directories; their shebang names the language.
  const shebang = !ext && text && text.startsWith('#!') ? text.slice(0, text.indexOf('\n') >>> 0) : ''
  if (/\b(node|deno|bun)\b/.test(shebang)) return FAMILIES.js
  if (/\bpython/.test(shebang)) return FAMILIES.python
  if (/\bruby\b/.test(shebang)) return FAMILIES.ruby
  if (/\b(ba|z|k|da)?sh\b/.test(shebang)) return FAMILIES.sh
  return null
}

// Blank out comments and string contents, keeping every newline and every column, so keywords and
// braces inside them stop counting and line numbers still line up with the original file.
function stripSource(text, fam) {
  const out = text.split('')
  const blank = (a, b) => { for (let k = a; k < b; k++) if (out[k] !== '\n') out[k] = ' ' }
  const n = text.length
  const charLiteral = /'(?:\\.[^'\n]{0,8}|[^'\\\n])'/y
  let i = 0
  while (i < n) {
    const c = text[i]
    const lineTok = fam.line.find((tok) => text.startsWith(tok, i))
    if (lineTok && !(lineTok === '#' && fam.hashNeedsSpace && i > 0 && !/\s/.test(text[i - 1]))) {
      const e = text.indexOf('\n', i)
      const end = e < 0 ? n : e
      blank(i, end)
      i = end
      continue
    }
    if (fam.block && text.startsWith('/*', i)) {
      const e = text.indexOf('*/', i + 2)
      const end = e < 0 ? n : e + 2
      blank(i, end)
      i = end
      continue
    }
    const triple = text.startsWith('"""', i) ? '"""' : fam.tripleSingle && text.startsWith("'''", i) ? "'''" : null
    if (triple) {
      const e = text.indexOf(triple, i + 3)
      const end = e < 0 ? n : e + 3
      blank(i, end)
      i = end
      continue
    }
    if (c === "'" && fam.single === 'char') {
      charLiteral.lastIndex = i
      const m = charLiteral.exec(text)
      if (m) { blank(i, i + m[0].length); i += m[0].length; continue }
      i++
      continue
    }
    if (c === '"' || (c === "'" && fam.single === 'string') || (c === '`' && fam.backtick)) {
      const multiline = c === '`' || (c === '"' && fam.multilineDouble)
      let j = i + 1
      while (j < n && text[j] !== c && (multiline || text[j] !== '\n')) j += text[j] === '\\' ? 2 : 1
      const end = Math.min(n, j < n && text[j] === c ? j + 1 : j)
      blank(i, end)
      i = end
      continue
    }
    i++
  }
  return out.join('')
}

const CONTROL = new Set(['if', 'else', 'for', 'foreach', 'while', 'switch', 'catch', 'try', 'do', 'finally', 'with',
  'return', 'using', 'lock', 'synchronized', 'unsafe', 'loop', 'match', 'select', 'defer', 'go', 'case', 'default',
  'guard', 'when', 'until', 'unless', 'elif', 'elsif', 'except'])
const TYPE_WORDS = /\b(?:class|interface|enum|struct|trait|impl|namespace|module|object|record|union|extension|protocol)\b/

const count = (s, ch) => s.split(ch).length - 1

function matchParen(t, open) {
  let depth = 0
  for (let k = open; k < t.length; k++) {
    if (t[k] === '(') depth++
    else if (t[k] === ')' && --depth === 0) return k
  }
  return -1
}

const assignedName = (t) => (t.match(/([A-Za-z_$][\w$]*)\s*(?:[:=]|<-)\s*(?:async\s+)?function\b/) || [])[1]

// Decide whether the text before a `{` is a function header, and name it. Heuristic on purpose: it
// has to read JS, Go, Rust, Java, C, shell and friends without a parser per language.
function functionName(header) {
  const t = header.replace(/\s+/g, ' ').trim()
  if (!t) return null
  if (/=>\s*$/.test(t)) {
    const m = t.match(/([A-Za-z_$][\w$]*)\s*(?:[:=]|<-)\s*(?:async\s*)?(?:<[^>]*>\s*)?(?:\(.*\)|[A-Za-z_$][\w$]*)\s*(?::[^=]*)?=>\s*$/)
    return m ? m[1] : '<anonymous>'
  }
  const first = (t.match(/^[A-Za-z_$][\w$]*/) || [''])[0]
  if (CONTROL.has(first)) return null
  const parenAt = t.indexOf('(')
  const pre = parenAt < 0 ? t : t.slice(0, parenAt)
  if (TYPE_WORDS.test(pre)) return null
  let m = t.match(/\bfunction\b\s*\*?\s*([A-Za-z_$][\w$]*)?\s*(?:<[^()]*>)?\s*\(/)
  if (m) return m[1] || assignedName(t) || '<anonymous>'
  m = t.match(/\bfunction\s+([A-Za-z_][\w-]*)\s*$/)   // bash: `function name {`
  if (m) return m[1]
  m = t.match(/\b(?:fn|func|fun|def|sub|proc)\b\s*(?:\([^)]*\)\s*)?([A-Za-z_$][\w$]*)\s*(?:<[^()]*>)?\s*\(/)
  if (m) return m[1]
  if (/\b(?:fn|func|fun)\s*\(/.test(t)) return '<anonymous>'
  m = t.match(/\bsub\s+([A-Za-z_]\w*)\s*$/)   // perl
  if (m) return m[1]
  if (parenAt < 0) return null
  // C-family functions and method shorthand: modifiers and types, a name, params, then only a
  // return type or qualifiers. Anything that looks like a call or an assignment is not a header.
  if (/[=;]|\b(?:return|new|await|throw|yield|typeof|sizeof)\b/.test(pre)) return null
  if (!/^[\w$\s<>[\],.*&:@~!]*$/.test(pre)) return null
  const nm = pre.match(/([A-Za-z_$~][\w$]*)\s*(?:<[^()]*>)?\s*$/)
  if (!nm || CONTROL.has(nm[1])) return null
  const close = matchParen(t, parenAt)
  if (close < 0) return null
  const rest = t.slice(close + 1)
  if (!/^[\s\w$<>[\],.:?*&|@-]*$/.test(rest)) return null
  return nm[1]
}

function headerBefore(s, brace, boundary) {
  let start = Math.max(boundary, s.lastIndexOf('\n', brace - 1) + 1)
  let text = s.slice(start, brace)
  // Pull in earlier lines for an Allman brace, a parameter list split across lines, or a return type /
  // `where` / `throws` clause that starts its own line.
  for (let back = 0; back < 10 && start > boundary; back++) {
    const needMore = !text.trim() || count(text, '(') < count(text, ')')
      || /^\s*(?:throws\b|where\b|->|:|\)|,)/.test(text)
    if (!needMore) break
    start = Math.max(boundary, s.lastIndexOf('\n', start - 2) + 1)
    text = s.slice(start, brace)
  }
  const lead = text.length - text.trimStart().length
  return { text, start: start + lead }
}

function braceFunctions(s) {
  const funcs = []
  const stack = []
  let boundary = 0
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (c === '{') {
      const h = headerBefore(s, i, boundary)
      const name = functionName(h.text)
      stack.push(name == null ? null : { name, start: h.start })
      boundary = i + 1
    } else if (c === '}') {
      const top = stack.pop()
      if (top) funcs.push({ name: top.name, start: top.start, end: i })
      boundary = i + 1
    } else if (c === ';') boundary = i + 1
  }
  // Unbalanced input (a regex literal with a brace, a template we could not read): close at EOF.
  for (const top of stack) if (top) funcs.push({ name: top.name, start: top.start, end: s.length - 1 })
  return funcs
}

// Indentation languages: a `def` owns every following line indented deeper than it (blank lines
// included). For Ruby the closing `end` sits at the def's own indent and is counted in.
function indentFunctions(s, lineStarts) {
  const lines = s.split('\n')
  const funcs = []
  const indentOf = (l) => l.length - l.trimStart().length
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^([ \t]*)(?:async\s+)?def\s+(?:self\.)?([A-Za-z_][\w?!=]*)/)
    if (!m) continue
    const indent = m[1].length
    let end = i
    for (let j = i + 1; j < lines.length; j++) {
      if (!lines[j].trim()) continue
      if (indentOf(lines[j]) <= indent) {
        if (lines[j].trim() === 'end') end = j
        break
      }
      end = j
    }
    funcs.push({ name: m[2], start: lineStarts[i] + indent, end: lineStarts[end] + lines[end].length })
  }
  return funcs
}

const lineIndex = (lineStarts, idx) => {
  let lo = 0
  let hi = lineStarts.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (lineStarts[mid] <= idx) lo = mid
    else hi = mid - 1
  }
  return lo
}

// Per-function length and ESTIMATED cyclomatic complexity (1 + decision points). Each decision is
// charged to the innermost function around it, so a callback's branches do not inflate its parent.
export function measureSource(text, filePath) {
  const fam = familyFor(filePath, text) || FAMILIES.js
  const s = stripSource(text, fam)
  const lineStarts = [0]
  for (let i = 0; i < s.length; i++) if (s[i] === '\n') lineStarts.push(i + 1)
  const totalLines = text.endsWith('\n') ? lineStarts.length - 1 : lineStarts.length
  const found = fam.indent ? indentFunctions(s, lineStarts) : braceFunctions(s)
  found.sort((a, b) => a.start - b.start || b.end - a.end)
  const decisions = [...s.matchAll(DECISIONS[fam.decisions])].map((m) => m.index)

  if (!found.length) {
    return { functions: [{ name: '<file>', line: 1, lines: Math.max(1, totalLines), complexity: 1 + decisions.length }] }
  }
  const tally = found.map(() => 0)
  for (const at of decisions) {
    let best = -1
    for (let k = 0; k < found.length && found[k].start <= at; k++) {
      if (at <= found[k].end && (best < 0 || found[k].end - found[k].start <= found[best].end - found[best].start)) best = k
    }
    if (best >= 0) tally[best]++
  }
  return {
    functions: found.map((f, k) => {
      const first = lineIndex(lineStarts, f.start)
      const last = lineIndex(lineStarts, f.end)
      return { name: f.name, line: first + 1, lines: last - first + 1, complexity: 1 + tally[k] }
    }),
  }
}

function measurable(rel) {
  const parts = rel.split('/')
  if (parts.slice(0, -1).some((p) => SKIP_SEGMENTS.has(p))) return false
  const base = parts[parts.length - 1]
  if (LOCKFILES.has(base) || base.endsWith('.lock')) return false
  if (/\.min\.[a-z]+$/i.test(base) || /\.(?:generated|pb)\.[a-z]+$/i.test(base)) return false
  return true
}

// Text, under the size cap, not binary. Returns null for anything that should not be read as code.
function readSource(repo, rel) {
  try {
    const file = path.join(repo, rel)
    if (fs.statSync(file).size > MAX_FILE_BYTES) return null
    const buf = fs.readFileSync(file)
    if (buf.subarray(0, 8000).includes(0)) return null
    return buf.toString('utf8')
  } catch { return null }
}

function runMeasures(repo, files, thresholds) {
  const functions = []
  const longLines = []
  let longLineCount = 0
  for (const rel of files) {
    if (!measurable(rel)) continue
    const text = readSource(repo, rel)
    // Only source code: prose and data files (Markdown, JSON, CSV) have long lines on purpose and no
    // functions, and flagging them would bury the real findings.
    if (text == null || !text.trim() || !familyFor(rel, text)) continue
    for (const f of measureSource(text, rel).functions) {
      const over = []
      if (f.complexity > thresholds.complexity.value) over.push('complexity')
      // A whole-file unit is not a function; its length is not a function-length finding.
      if (f.name !== '<file>' && f.lines > thresholds.functionLines.value) over.push('functionLines')
      functions.push({ file: rel, ...f, over })
    }
    let perFile = 0
    text.split('\n').forEach((line, k) => {
      const length = [...line.replace(/\r$/, '')].length
      if (length <= thresholds.lineLength.value) return
      longLineCount++
      if (perFile++ < LONG_LINES_PER_FILE) longLines.push({ file: rel, line: k + 1, length })
    })
  }
  return { functions, longLines, longLineCount }
}

// ── Review sample ──────────────────────────────────────────────────────────

// max(3, 10%) of the functions nobody is already obliged to read, reproducibly chosen.
export function pickSample(items, seed) {
  const want = Math.min(items.length, Math.max(3, Math.ceil(items.length * 0.1)))
  const rand = prng(hash32(String(seed)))
  const idx = items.map((_, k) => k)
  for (let k = 0; k < want; k++) {
    const j = k + Math.floor(rand() * (idx.length - k))
    ;[idx[k], idx[j]] = [idx[j], idx[k]]
  }
  return idx.slice(0, want).sort((a, b) => a - b).map((k) => items[k])
}

// ── Test guard ─────────────────────────────────────────────────────────────

const isTestFile = (rel) => /test|spec/i.test(rel)
const ASSERTIONS = /\bassert|expect\(|\bshould\b|\bt\.Error|\bt\.Fatal/g
const SKIPS = /\b[sS]kip|xfail|\.only\(|\btodo\b|@Disabled|@Ignore/g
const tally = (text, re) => (text.match(re) || []).length

// ── Main ───────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const opts = { repo: null, scope: 'changed', base: null, fix: false, discover: false, json: false, out: null, seed: null }
  const valued = { '--repo': 'repo', '--scope': 'scope', '--base': 'base', '--out': 'out', '--seed': 'seed' }
  const flags = { '--fix': 'fix', '--discover': 'discover', '--json': 'json' }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (flags[a]) { opts[flags[a]] = true; continue }
    if (valued[a]) {
      const v = argv[i + 1]
      if (v === undefined || v.startsWith('--')) throw new UsageError(`${a} needs a value`)
      opts[valued[a]] = v
      i++
      continue
    }
    throw new UsageError(`unknown argument ${a} (usage: hygiene.mjs [--repo <dir>] [--scope changed|all] [--base <ref>] [--fix] [--discover] [--json] [--out <file>] [--seed <text>])`)
  }
  if (!['changed', 'all'].includes(opts.scope)) throw new UsageError(`--scope must be "changed" or "all", not "${opts.scope}"`)
  return opts
}

function summarize(r) {
  const ran = r.tools.filter((t) => !t.skipped)
  const failed = ran.filter((t) => !t.ok)
  const weakened = r.testGuard.filter((t) => t.weakened)
  const over = r.review.over.length
  const parts = []
  if (weakened.length) parts.push(`${weakened.length} test file(s) lost assertions or gained skips during fixing`)
  if (!r.configured) parts.push('no tools configured')
  else if (ran.length) parts.push(failed.length ? `${failed.length} of ${ran.length} tool(s) failed` : `all ${ran.length} tool(s) passed`)
  else parts.push('no configured tool had files to check')
  parts.push(over ? `${over} function(s) over a threshold` : 'no function over a threshold')
  if (r.measures.longLineCount) parts.push(`${r.measures.longLineCount} long line(s)`)
  return `${r.files.length} file(s) in scope: ${parts.join(', ')}.`
}

function humanReport(r) {
  const lines = []
  const fn = (f) => `${f.file}:${f.line} ${f.name} (complexity ~${f.complexity}, ${f.lines} lines)`
  lines.push(`\nHygiene — ${r.scope} scope, ${r.files.length} file(s)${r.base ? `, base ${r.base}` : ''}`)
  if (r.baseNote) lines.push(`  note: ${r.baseNote}`)
  for (const t of r.testGuard.filter((g) => g.weakened)) {
    lines.push(`  ⚠ TEST WEAKENED: ${t.file} (assertions ${t.assertionsBefore}→${t.assertionsAfter}, skips ${t.skipsBefore}→${t.skipsAfter})`)
  }
  for (const t of r.tools) {
    const state = t.skipped ? `- skipped (${t.outputTail})` : t.timedOut ? '✗ timed out'
      : t.ok ? '✓ passed' : `✗ failed (exit ${t.exit})`
    lines.push(`  ${t.label} [${t.kind}]: ${state}${t.fixed ? ' after fixing' : ''}`)
    if (!t.ok && !t.skipped && t.outputTail) {
      for (const l of t.outputTail.split('\n').slice(-8)) lines.push(`      ${l}`)
    }
  }
  if (!r.configured) {
    lines.push(`  No ${CONFIG_REL}, so no tools ran.`)
  }
  if (r.discovered.length && (!r.configured || r.discoverRequested)) {
    lines.push(`  Candidate tools found in this repository:`)
    for (const d of r.discovered) lines.push(`    ${d.label} [${d.kind}] from ${d.source}: ${d.check}`)
    if (!r.configured) {
      const tools = r.discovered.map(({ source, ...rest }) => rest)
      lines.push(`  To use them, save the ones you trust as ${CONFIG_REL}:`)
      for (const l of JSON.stringify({ tools }, null, 2).split('\n')) lines.push(`    ${l}`)
    }
  } else if (!r.configured) {
    lines.push(`  No candidate tools found. Create ${CONFIG_REL} with a "tools" list to run your linters.`)
  }
  const m = r.measures
  const th = m.thresholds
  lines.push(`Measures (estimated): ${m.functions.length} function(s), ${r.review.over.length} over a threshold, ${m.longLineCount} long line(s)`)
  lines.push(`  thresholds: complexity ${th.complexity.value} (${th.complexity.from}), function lines ${th.functionLines.value} (${th.functionLines.from}), line length ${th.lineLength.value} (${th.lineLength.from})`)
  if (m.complexityTool) lines.push(`  complexity is also checked by "${m.complexityTool}"; its verdict outranks this estimate`)
  for (const f of r.review.over) lines.push(`  over ${f.over.join('+')}: ${fn(f)}`)
  for (const f of r.review.sample) lines.push(`  sample: ${fn(f)}`)
  if (m.longLineCount) {
    const shown = m.longLines.slice(0, 5).map((l) => `${l.file}:${l.line} (${l.length})`).join(', ')
    lines.push(`  long lines: ${shown}${m.longLineCount > 5 ? ', …' : ''}`)
  }
  lines.push(`\n${r.summary}\n`)
  return lines.join('\n')
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const start = path.resolve(opts.repo || process.cwd())
  if (!fs.existsSync(start)) throw new UsageError(`--repo ${opts.repo} does not exist`)
  const top = git(start, ['rev-parse', '--show-toplevel'])
  if (!top.ok) throw new UsageError(`${start} is not inside a git repository`)
  const repo = top.out.trim()

  const config = loadConfig(repo)
  const tools = config ? config.tools : []
  const { base, note } = opts.scope === 'all' ? { base: null, note: '' } : resolveBase(repo, opts.base)
  const files = scopeFiles(repo, opts.scope, base)

  // Hold test files BEFORE any fixer touches them; after is compared against this, not against git,
  // so uncommitted test edits the user made on purpose are not blamed on the fixer.
  const guardBefore = new Map()
  if (opts.fix) for (const f of files) if (isTestFile(f)) {
    const text = readSource(repo, f)
    if (text != null) guardBefore.set(f, text)
  }

  const fixedTools = new Set()
  if (opts.fix) {
    for (const t of tools) {
      if (!t.fix || skipReason({ ...t, check: t.fix }, files)) continue
      await runCommand(t.fix, toolFiles(t, files), repo, t.timeoutSeconds)
      fixedTools.add(t)
    }
  }

  const toolResults = []
  for (const t of tools) {
    const reason = skipReason(t, files)
    if (reason) {
      toolResults.push({ label: t.label, kind: t.kind, command: t.check, ok: true, exit: null, skipped: true, timedOut: false, fixed: false, outputTail: reason })
      continue
    }
    const r = await runCommand(t.check, toolFiles(t, files), repo, t.timeoutSeconds)
    toolResults.push({ label: t.label, kind: t.kind, command: r.command, ok: r.ok, exit: r.exit, skipped: false, timedOut: r.timedOut, fixed: fixedTools.has(t), outputTail: r.outputTail })
  }

  const testGuard = [...guardBefore].map(([file, before]) => {
    const after = readSource(repo, file) ?? ''
    const g = {
      file,
      assertionsBefore: tally(before, ASSERTIONS), assertionsAfter: tally(after, ASSERTIONS),
      skipsBefore: tally(before, SKIPS), skipsAfter: tally(after, SKIPS),
    }
    g.weakened = g.assertionsAfter < g.assertionsBefore || g.skipsAfter > g.skipsBefore
    return g
  })

  const thresholds = resolveThresholds(config ? config.thresholds : {}, repo)
  const measured = runMeasures(repo, files, thresholds)
  const complexityTool = (tools.find((t) => t.kind === 'complexity') || {}).label || null
  const sampleSeed = opts.seed ?? hash32(files.join('\n')).toString(16).padStart(8, '0')
  const over = measured.functions.filter((f) => f.over.length)
  const rest = measured.functions.filter((f) => !f.over.length)

  const result = {
    repo, scope: opts.scope, base, baseNote: note, files, configured: !!config,
    tools: toolResults,
    discovered: !config || opts.discover ? discover(repo) : [],
    measures: { estimated: true, complexityTool, thresholds, ...measured },
    review: { over, sample: pickSample(rest, sampleSeed), sampleSeed },
    testGuard,
    summary: '',
  }
  result.summary = summarize(result)

  const needsAttention = toolResults.some((t) => !t.ok && !t.skipped) || over.length > 0
    || measured.longLineCount > 0 || testGuard.some((g) => g.weakened)

  if (opts.out) {
    const outFile = path.resolve(opts.out)
    try {
      fs.mkdirSync(path.dirname(outFile), { recursive: true })
      fs.writeFileSync(outFile, `${JSON.stringify(result, null, 2)}\n`)
    } catch (e) { throw new UsageError(`cannot write --out ${opts.out}: ${e.message}`) }
  }
  if (opts.json) console.log(JSON.stringify(result, null, 2))
  else console.log(humanReport({ ...result, discoverRequested: opts.discover }))
  return needsAttention ? 1 : 0
}

const invokedDirectly = (() => {
  try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)) } catch { return false }
})()

if (invokedDirectly) {
  main().then((code) => { process.exitCode = code }, (e) => {
    console.error(`hygiene: ${e instanceof UsageError ? e.message : `unexpected error: ${e && e.message}`}`)
    process.exitCode = 2
  })
}
