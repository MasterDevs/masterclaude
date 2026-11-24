#!/usr/bin/env node

// Fast, model-free regression checks for hygiene.mjs: scope, tool running, discovery, the built-in
// measures, the review sample and the test guard. Every repository here is a throwaway under tmpdir.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SCRIPT = path.join(ROOT, 'plugins/masterdevs/scripts/hygiene.mjs')
const { measureSource, pickSample, resolveThresholds, discover } = await import(SCRIPT)
const { globMatch } = await import(path.join(ROOT, 'plugins/masterdevs/scripts/harness.mjs'))
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'masterdevs-hygiene-'))
const env = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Example', GIT_AUTHOR_EMAIL: 'example@example.com',
  GIT_COMMITTER_NAME: 'Example', GIT_COMMITTER_EMAIL: 'example@example.com',
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
}

let repoCount = 0
function newRepo(files = {}) {
  const repo = path.join(scratch, `repo-${++repoCount}`)
  fs.mkdirSync(repo, { recursive: true })
  git(repo, 'init', '--quiet', '-b', 'main')
  write(repo, { 'README.md': '# example\n', ...files })
  git(repo, 'add', '-A')
  git(repo, 'commit', '--quiet', '-m', 'initial')
  git(repo, 'checkout', '--quiet', '-b', 'feature')
  return repo
}

function git(repo, ...args) {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: 'pipe', env }).trim()
}

function write(repo, files) {
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true })
    fs.writeFileSync(path.join(repo, rel), body)
  }
}

function config(repo, cfg) {
  write(repo, { '.masterdevs/hygiene.json': typeof cfg === 'string' ? cfg : JSON.stringify(cfg) })
}

function run(repo, ...args) {
  const result = spawnSync(process.execPath, [SCRIPT, '--repo', repo, ...args], { cwd: repo, env, encoding: 'utf8' })
  let json = null
  if (args.includes('--json') && result.status !== 2) json = JSON.parse(result.stdout)
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, json }
}

const tool = (r, label) => r.json.tools.find((t) => t.label === label)

const scenarios = []
function scenario(name, check) {
  check()
  scenarios.push(name)
  console.log(`✓ ${name}`)
}

try {
  scenario('changed scope finds committed, staged, unstaged and untracked files and drops deleted ones', () => {
    const repo = newRepo({ 'a.js': 'const a = 1\n', 'gone.js': 'const g = 1\n', '.gitignore': '*.log\n' })
    write(repo, { 'b.js': 'const b = 1\n' })
    git(repo, 'add', 'b.js')
    git(repo, 'commit', '--quiet', '-m', 'branch work')
    write(repo, { 'c.js': 'const c = 1\n' })
    git(repo, 'add', 'c.js')
    write(repo, { 'a.js': 'const a = 2\n', 'd e.js': 'const d = 1\n', 'noise.log': 'ignored\n' })
    git(repo, 'rm', '--quiet', 'gone.js')
    const r = run(repo, '--json')
    assert.equal(r.json.base, 'main')
    assert.deepEqual(r.json.files, ['a.js', 'b.js', 'c.js', 'd e.js'])
    assert.equal(r.json.configured, false)
    assert.deepEqual(r.json.tools, [])
  })

  scenario('without a default branch, only uncommitted work is in scope and the output says so', () => {
    const repo = newRepo({ 'a.js': 'const a = 1\n' })
    git(repo, 'branch', '-m', 'main', 'trunk')
    write(repo, { 'new.js': 'const n = 1\n' })
    const r = run(repo, '--json')
    assert.equal(r.json.base, 'HEAD')
    assert.match(r.json.baseNote, /no default branch found/)
    assert.deepEqual(r.json.files, ['new.js'])
  })

  scenario('scope all covers every tracked file', () => {
    const repo = newRepo({ 'a.js': 'const a = 1\n', 'src/b.py': 'x = 1\n' })
    const r = run(repo, '--json', '--scope', 'all')
    assert.deepEqual(r.json.files, ['README.md', 'a.js', 'src/b.py'])
    assert.equal(r.json.base, null)
  })

  scenario('a passing tool reports ok and exits 0', () => {
    const repo = newRepo()
    write(repo, { 'a.js': 'const a = 1\n' })
    config(repo, { tools: [{ label: 'lint', kind: 'lint', check: 'true {files}' }] })
    const r = run(repo, '--json')
    assert.equal(r.status, 0, r.stdout)
    assert.equal(tool(r, 'lint').ok, true)
    assert.equal(tool(r, 'lint').exit, 0)
    assert.equal(r.json.configured, true)
  })

  scenario('a failing tool exits 1 and keeps the tail of its output', () => {
    const repo = newRepo()
    write(repo, { 'a.js': 'const a = 1\n' })
    const noisy = 'i=0; while [ $i -lt 100 ]; do echo "line $i"; i=$((i+1)); done; echo boom >&2; exit 3'
    config(repo, { tools: [{ label: 'types', kind: 'types', check: noisy }] })
    const r = run(repo, '--json')
    assert.equal(r.status, 1)
    const t = tool(r, 'types')
    assert.equal(t.ok, false)
    assert.equal(t.exit, 3)
    assert.match(t.outputTail, /boom$/)
    assert.ok(!t.outputTail.includes('line 0\n'), 'output should be trimmed to the tail')
    assert.ok(t.outputTail.split('\n').length <= 40)
  })

  scenario('{files} receives only matching files, each quoted, and a name with a space works', () => {
    const repo = newRepo()
    write(repo, { 'src/one two.ts': 'export const a = 1\n', 'src/b.ts': 'export const b = 1\n', 'c.py': 'x = 1\n' })
    const listFile = path.join(scratch, 'args.txt')
    config(repo, { tools: [{ label: 'ts', check: `for f in {files}; do printf '%s\\n' "$f"; done > '${listFile}'`, match: ['src/**/*.ts'] }] })
    const r = run(repo, '--json')
    assert.equal(tool(r, 'ts').ok, true, tool(r, 'ts').outputTail)
    assert.deepEqual(fs.readFileSync(listFile, 'utf8').trim().split('\n'), ['src/b.ts', 'src/one two.ts'])
  })

  scenario('a tool whose match finds no file is skipped', () => {
    const repo = newRepo()
    write(repo, { 'a.js': 'const a = 1\n' })
    config(repo, { tools: [{ label: 'gofmt', check: 'false {files}', match: '*.go' }] })
    const r = run(repo, '--json')
    assert.equal(tool(r, 'gofmt').skipped, true)
    assert.equal(r.status, 0)
  })

  scenario('a command without {files} runs once for the whole project', () => {
    const repo = newRepo()
    write(repo, { 'a.js': 'const a = 1\n', 'b.js': 'const b = 1\n' })
    const counter = path.join(scratch, 'count.txt')
    config(repo, { tools: [{ label: 'project', check: `echo run >> '${counter}'` }] })
    run(repo, '--json')
    assert.equal(fs.readFileSync(counter, 'utf8'), 'run\n')
  })

  scenario('--fix runs the fixer, re-checks, and reports the second result', () => {
    const repo = newRepo()
    write(repo, { 'notes.txt': 'BAD\n' })
    config(repo, { tools: [
      { label: 'clean', kind: 'format', check: '! grep -l BAD {files}', fix: "for f in {files}; do printf 'GOOD\\n' > \"$f\"; done", match: '*.txt' },
      { label: 'plain', check: 'true' },
    ] })
    const before = run(repo, '--json')
    assert.equal(tool(before, 'clean').ok, false)
    const r = run(repo, '--json', '--fix')
    assert.equal(tool(r, 'clean').ok, true)
    assert.equal(tool(r, 'clean').fixed, true)
    assert.equal(tool(r, 'plain').fixed, false)
    assert.equal(fs.readFileSync(path.join(repo, 'notes.txt'), 'utf8'), 'GOOD\n')
    assert.equal(r.status, 0)
  })

  scenario('a timeout is reported as a failed tool, not thrown', () => {
    const repo = newRepo()
    write(repo, { 'a.js': 'const a = 1\n' })
    config(repo, { tools: [{ label: 'slow', check: 'sleep 20', timeoutSeconds: 0.5 }] })
    const started = Date.now()
    const r = run(repo, '--json')
    assert.ok(Date.now() - started < 10_000, 'the timeout should stop the tool')
    assert.equal(r.status, 1)
    assert.equal(tool(r, 'slow').timedOut, true)
    assert.equal(tool(r, 'slow').ok, false)
  })

  scenario('an invalid config exits 2 with one plain line naming the problem', () => {
    const repo = newRepo()
    config(repo, '{ "tools": [ ')
    let r = run(repo, '--json')
    assert.equal(r.status, 2)
    assert.match(r.stderr, /not valid JSON/)
    assert.equal(r.stderr.trim().split('\n').length, 1)
    config(repo, { tools: [{ label: 'x' }] })
    r = run(repo, '--json')
    assert.equal(r.status, 2)
    assert.match(r.stderr, /tools\[0\]\.check/)
    r = run(repo, '--scope', 'some')
    assert.equal(r.status, 2)
  })

  scenario('with no config nothing runs and candidates are discovered from package.json and pyproject', () => {
    const repo = newRepo({
      'package.json': JSON.stringify({ scripts: { lint: 'eslint .', test: 'node test.js' } }),
      'pyproject.toml': '[project]\nname = "x"\n\n[tool.ruff]\nline-length = 100\n',
    })
    write(repo, { 'a.py': 'x = 1\n' })
    const r = run(repo, '--json')
    assert.equal(r.json.configured, false)
    assert.deepEqual(r.json.tools, [])
    const labels = r.json.discovered.map((d) => `${d.label}@${d.source}`)
    assert.ok(labels.includes('lint@package.json'), labels.join(', '))
    assert.ok(labels.includes('ruff@pyproject.toml'), labels.join(', '))
    assert.equal(r.json.discovered.find((d) => d.label === 'lint').check, 'npm run lint')
    assert.equal(discover(repo).length, r.json.discovered.length)
    const human = run(repo)
    assert.match(human.stdout, /\.masterdevs\/hygiene\.json/)
  })

  scenario('complexity estimates match known decision counts in JS and Python', () => {
    const js = [
      'function classify(x, y) {',
      '  if (x > 0 && y > 0) {',          // if, &&
      "    return 'both'",
      '  } else if (x > 0 || y > 0) {',   // if, ||
      "    return 'one'",
      '  }',
      '  for (const v of [x, y]) { while (v) { break } }', // for, while
      "  return x ? 'a' : 'b'",           // ternary
      '}',
      'const pick = (o) => {',
      '  switch (o) { case 1: return 1; case 2: return 2 }', // case, case
      '}',
    ].join('\n')
    const fns = measureSource(js, 'a.js').functions
    assert.deepEqual(fns.map((f) => [f.name, f.line, f.lines, f.complexity]), [['classify', 1, 9, 8], ['pick', 10, 3, 3]])
    const py = [
      'def outer(a, b):',
      '    if a and b:',             // if, and
      '        return 1',
      '    elif a or b:',            // elif, or
      '        for i in range(3):',  // for
      '            pass',
      '    try:',
      '        pass',
      '    except ValueError:',      // except
      '        pass',
      '    return 0',
      '',
      'def other():',
      '    return 1',
    ].join('\n')
    const pfns = measureSource(py, 'a.py').functions
    assert.deepEqual(pfns.map((f) => [f.name, f.line, f.complexity]), [['outer', 1, 7], ['other', 13, 1]])
  })

  scenario('keywords inside strings and comments are not counted', () => {
    const js = [
      'function quiet() {',
      '  // if for while && ||',
      "  const a = 'if (x && y) || z ? 1 : 2'",
      '  const b = "for while catch"',
      '  /* if case',
      '     while */',
      '  const c = `if ${a} || b`',
      '  return a',
      '}',
    ].join('\n')
    assert.equal(measureSource(js, 'a.js').functions[0].complexity, 1)
    const py = 'def quiet():\n    """if and or\n    while for"""\n    # if elif\n    return "if a and b"\n'
    assert.equal(measureSource(py, 'a.py').functions[0].complexity, 1)
    const fileUnit = measureSource('echo "if"\n', 'notes.sh').functions
    assert.deepEqual(fileUnit.map((f) => [f.name, f.complexity]), [['<file>', 1]])
  })

  scenario('thresholds come from config, then .editorconfig, then defaults, each with its source', () => {
    const dir = path.join(scratch, 'thresholds')
    fs.mkdirSync(dir)
    fs.writeFileSync(path.join(dir, '.editorconfig'), 'root = true\n\n[*]\nmax_line_length = 100\n')
    const t = resolveThresholds({ complexity: 7 }, dir)
    assert.deepEqual(t.complexity, { value: 7, from: 'config' })
    assert.deepEqual(t.lineLength, { value: 100, from: 'repository:.editorconfig' })
    assert.deepEqual(t.functionLines, { value: 60, from: 'default' })
    const both = resolveThresholds({ lineLength: 90 }, dir)
    assert.deepEqual(both.lineLength, { value: 90, from: 'config' })
    const none = resolveThresholds({}, path.join(scratch, 'does-not-exist'))
    assert.deepEqual(none.complexity, { value: 10, from: 'default' })
    assert.deepEqual(none.lineLength, { value: 120, from: 'default' })
  })

  scenario('globs support *, ** and ?, and a pattern without / matches the basename', () => {
    assert.ok(globMatch('*.js', 'deep/dir/a.js'))
    assert.ok(!globMatch('*.js', 'a.jsx'))
    assert.ok(globMatch('src/**/*.ts', 'src/a.ts'))
    assert.ok(globMatch('src/**/*.ts', 'src/x/y/a.ts'))
    assert.ok(!globMatch('src/*.ts', 'src/x/a.ts'))
    assert.ok(globMatch('file?.py', 'pkg/file1.py'))
    assert.ok(!globMatch('file?.py', 'file10.py'))
  })

  scenario('the sample is the same for the same seed and differs for another', () => {
    const items = Array.from({ length: 50 }, (_, k) => ({ id: k }))
    const a = pickSample(items, 'seed-a')
    assert.equal(a.length, 5)
    assert.deepEqual(pickSample(items, 'seed-a'), a)
    assert.notDeepEqual(pickSample(items, 'seed-b'), a)
    assert.equal(pickSample(items.slice(0, 2), 'x').length, 2)
    assert.equal(pickSample(items.slice(0, 12), 'x').length, 3)
  })

  scenario('functions over a threshold are in review.over and never in review.sample', () => {
    const repo = newRepo()
    const simple = Array.from({ length: 8 }, (_, k) => `function s${k}(a) {\n  return a\n}\n`).join('')
    const busy = 'function busy(a, b) {\n  if (a) { return 1 }\n  if (b) { return 2 }\n  return a && b\n}\n'
    write(repo, { 'src/app.js': simple + busy })
    config(repo, { thresholds: { complexity: 3 } })
    const r = run(repo, '--json')
    assert.equal(r.status, 1)
    assert.deepEqual(r.json.review.over.map((f) => f.name), ['busy'])
    assert.deepEqual(r.json.review.over[0].over, ['complexity'])
    assert.equal(r.json.review.sample.length, 3)
    assert.ok(!r.json.review.sample.some((f) => f.name === 'busy'))
    assert.deepEqual(run(repo, '--json').json.review.sample, r.json.review.sample, 'same change, same sample')
    assert.equal(r.json.measures.estimated, true)
  })

  scenario('the test guard flags a fixer that deletes an assertion and passes one that only reformats', () => {
    const body = "test('adds', () => {\n  expect(add(1, 2)).toBe(3)\n  expect(add(2,   2)).toBe(4)\n})\n"
    const cutter = "for f in {files}; do grep -v 'add(2' \"$f\" > \"$f.tmp\"; mv \"$f.tmp\" \"$f\"; done"
    const tidier = "for f in {files}; do sed 's/,  */, /g' \"$f\" > \"$f.tmp\"; mv \"$f.tmp\" \"$f\"; done"

    const bad = newRepo()
    write(bad, { 'tests/add.test.js': body })
    config(bad, { tools: [{ label: 'fmt', kind: 'format', check: 'true', fix: cutter, match: '*.js' }] })
    let r = run(bad, '--json', '--fix')
    assert.equal(r.status, 1)
    assert.deepEqual(r.json.testGuard, [{ file: 'tests/add.test.js', assertionsBefore: 2, assertionsAfter: 1, skipsBefore: 0, skipsAfter: 0, weakened: true }])
    write(bad, { 'tests/add.test.js': body })
    const human = run(bad, '--fix')
    assert.match(human.stdout.split('\n').filter(Boolean)[1], /TEST WEAKENED/)

    const good = newRepo()
    write(good, { 'tests/add.test.js': body })
    config(good, { tools: [{ label: 'fmt', kind: 'format', check: 'true', fix: tidier, match: '*.js' }] })
    r = run(good, '--json', '--fix')
    assert.equal(r.json.testGuard[0].weakened, false)
    assert.equal(r.json.testGuard[0].assertionsAfter, 2)
    assert.match(fs.readFileSync(path.join(good, 'tests/add.test.js'), 'utf8'), /add\(2, 2\)/)
    assert.equal(r.status, 0, r.json.summary)
  })

  scenario('a kind:"complexity" tool is named as the authority over the estimate, and --out writes the JSON', () => {
    const repo = newRepo()
    write(repo, { 'a.js': 'function a() {\n  return 1\n}\n' })
    config(repo, { tools: [{ label: 'cc', kind: 'complexity', check: 'true' }] })
    const out = path.join(scratch, 'out', 'report.json')
    const r = run(repo, '--out', out)
    assert.equal(r.status, 0)
    const saved = JSON.parse(fs.readFileSync(out, 'utf8'))
    assert.equal(saved.measures.complexityTool, 'cc')
    assert.match(r.stdout, /outranks this estimate/)
  })

  console.log(`\n${scenarios.length}/${scenarios.length} scenarios passed`)
} catch (e) {
  console.error(`\n✗ scenario ${scenarios.length + 1} failed: ${e.message}`)
  process.exitCode = 1
} finally {
  fs.rmSync(scratch, { recursive: true, force: true })
}
