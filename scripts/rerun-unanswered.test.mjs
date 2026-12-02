import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { classifyResults } from './lib/classify.mjs'
import { rerunTimeoutMs, testNamesPattern } from './lib/vitest-subset.mjs'
import { DEFAULT_BUDGET_MS, batchesOf, gate, maxTestsPerBatch, minBatchStartMs, mergeRerun, parseArgs, planRerun, run, unansweredTests } from './rerun-unanswered.mjs'

// The emulator re-run. The merge is a pure function over two Vitest JSON
// documents, so most of what can go wrong with it is pinned here without
// spawning anything: which tests a re-run answer replaces, which it leaves
// alone, and what it records on the ones it touches. The run() tests at the
// end drive the whole script with a fake vitest, to pin the gates and where
// files are written.

const noAnswer = (reason) => ({ indeterminate: { reason, at: 'test' } })

function assertion(names, status, meta = {}) {
  return {
    ancestorTitles: names.slice(0, -1),
    fullName: names.join(' '),
    status,
    title: names.at(-1),
    duration: 1.25,
    failureMessages: status === 'failed' ? [`AssertionError: ${names.at(-1)}`] : [],
    meta,
    tags: ['data-plane'],
    benchmarks: [],
  }
}

function fileResult(name, assertionResults) {
  const failed = assertionResults.some((a) => a.status === 'failed')
  return { assertionResults, startTime: 1, endTime: 2, status: failed ? 'failed' : 'passed', message: '', name }
}

function vitestDoc(files, startTime = 1_800_000_000_000) {
  const all = files.flatMap((f) => f.assertionResults)
  const count = (s) => all.filter((a) => a.status === s).length
  return {
    numTotalTestSuites: files.length,
    numPassedTestSuites: files.filter((f) => f.status === 'passed').length,
    numFailedTestSuites: files.filter((f) => f.status === 'failed').length,
    numPendingTestSuites: 0,
    numTotalTests: all.length,
    numPassedTests: count('passed'),
    numFailedTests: count('failed'),
    numPendingTests: count('skipped'),
    numTodoTests: 0,
    snapshot: {},
    startTime,
    success: count('failed') === 0,
    testResults: files,
  }
}

const A = 'tests/tier1/a.test.ts'
const B = 'tests/tier2/b.test.ts'
const C = 'tests/tier2/c.test.ts'
// A fresh run writes the runner's absolute paths; the committed file may not.
const abs = (file) => `/home/runner/work/suite/suite/${file}`
const SEQ = { sequential: true }

// The first run: two tests that got no answer in A and B, one inside a
// describe marked sequential in C, and every other kind of result around them.
function firstRun() {
  return vitestDoc([
    fileResult(A, [
      assertion(['A', 'passes'], 'passed'),
      assertion(['A', 'stuck'], 'failed', noAnswer('transport')),
      assertion(['A', 'wrong'], 'failed'),
    ]),
    fileResult(B, [
      assertion(['B', 'slow'], 'failed', noAnswer('table-active-timeout')),
      assertion(['B', 'skips'], 'skipped'),
    ]),
    fileResult(C, [
      assertion(['C', 'one'], 'passed', SEQ),
      assertion(['C', 'two'], 'failed', { ...SEQ, ...noAnswer('read-settle-timeout') }),
      assertion(['C', 'inner', 'three'], 'passed', SEQ),
      assertion(['D', 'other'], 'passed'),
    ]),
  ])
}

const rerunOf = (files) => vitestDoc(files.map(([file, ars]) => fileResult(abs(file), ars)))

const find = (doc, file, names) =>
  doc.testResults
    .find((tr) => tr.name === file)
    .assertionResults.find((a) => JSON.stringify([...a.ancestorTitles, a.title]) === JSON.stringify(names))

const verdictOf = (doc, file, names) =>
  classifyResults(doc).find((v) => v.file === file && v.fullName === names.join(' '))

// Every assertion other than the named ones, as JSON, so "left alone" means
// byte-identical rather than merely equal in the fields a test happens to read.
const othersOf = (doc, except) =>
  doc.testResults.flatMap((tr) =>
    tr.assertionResults
      .filter((a) => !except.some(([f, n]) => tr.name === f && a.fullName === n.join(' ')))
      .map((a) => `${tr.name}\n${JSON.stringify(a)}`),
  )

// The 600-test cases plan and merge a large document many times over, which
// takes about 0.4 s alone and many times that on a busy machine.
const LARGE_RUN_MS = 60_000

const merge = (first, rerun, sidecar = null) =>
  mergeRerun(first, rerun, { requested: unansweredTests(first), rerunSidecar: sidecar }).doc

describe('the tests a re-run asks for', () => {
  it('are the test-level no-answers, with their name parts, file and first reason', () => {
    expect(unansweredTests(firstRun())).toEqual([
      { file: A, names: ['A', 'stuck'], firstReason: 'transport', sequential: false },
      { file: B, names: ['B', 'slow'], firstReason: 'table-active-timeout', sequential: false },
      { file: C, names: ['C', 'two'], firstReason: 'read-settle-timeout', sequential: true },
    ])
  })

  it('reads an absolute path in the results as the repo-relative one', () => {
    const first = firstRun()
    first.testResults[0].name = abs(A)
    expect(unansweredTests(first)[0].file).toBe(A)
  })
})

describe('planning the re-run', () => {
  it('selects each requested test, and the whole describe for one marked sequential', () => {
    const first = firstRun()
    const plan = planRerun(first, unansweredTests(first))
    expect(plan.files).toEqual([A, B, C])
    expect(plan.selection).toEqual([
      { file: A, names: ['A', 'stuck'] },
      { file: B, names: ['B', 'slow'] },
      { file: C, names: ['C', 'one'] },
      { file: C, names: ['C', 'two'] },
      { file: C, names: ['C', 'inner', 'three'] },
    ])
    // D is in the same file but not in the sequential describe.
    expect(plan.pattern).toBe(testNamesPattern(plan.selection.map((s) => s.names)))
    expect(plan.selection.some((s) => s.names[0] === 'D')).toBe(false)
  })

  it('widens no further than the outermost describe every test of which is marked', () => {
    const first = vitestDoc([
      fileResult(C, [
        assertion(['Top', 'Ordered', 'one'], 'passed', SEQ),
        assertion(['Top', 'Ordered', 'two'], 'failed', { ...SEQ, ...noAnswer('transport') }),
        assertion(['Top', 'loose'], 'passed'),
      ]),
    ])
    expect(planRerun(first, unansweredTests(first)).selection.map((s) => s.names)).toEqual([
      ['Top', 'Ordered', 'one'],
      ['Top', 'Ordered', 'two'],
    ])
  })
})

describe('merging a re-run back', () => {
  it('a re-run pass replaces the no-answer, with no indeterminate marker, and records the first reason', () => {
    const first = firstRun()
    const merged = merge(first, rerunOf([[A, [assertion(['A', 'stuck'], 'passed')]]]))
    const got = find(merged, A, ['A', 'stuck'])
    expect(got.status).toBe('passed')
    expect(got.meta.indeterminate).toBeUndefined()
    expect(got.meta.rerun).toEqual({ firstReason: 'transport' })
    expect(verdictOf(merged, A, ['A', 'stuck']).verdict).toBe('pass')
    expect(othersOf(merged, [[A, ['A', 'stuck']]])).toEqual(othersOf(first, [[A, ['A', 'stuck']]]))
  })

  it('a re-run that fails with an answer is merged as a plain fail', () => {
    const merged = merge(firstRun(), rerunOf([[A, [assertion(['A', 'stuck'], 'failed')]]]))
    expect(verdictOf(merged, A, ['A', 'stuck'])).toMatchObject({ verdict: 'fail' })
    expect(verdictOf(merged, A, ['A', 'stuck']).reason).toBeUndefined()
    expect(find(merged, A, ['A', 'stuck']).failureMessages).toEqual(['AssertionError: stuck'])
  })

  it('a second no-answer stays a no-answer and keeps both reasons', () => {
    const merged = merge(firstRun(), rerunOf([[A, [assertion(['A', 'stuck'], 'failed', noAnswer('throttle-exhausted'))]]]))
    const got = find(merged, A, ['A', 'stuck'])
    expect(got.meta.indeterminate).toEqual({ reason: 'throttle-exhausted', at: 'test' })
    expect(got.meta.rerun).toEqual({ firstReason: 'transport' })
    expect(verdictOf(merged, A, ['A', 'stuck'])).toMatchObject({
      verdict: 'indeterminate',
      reason: { reason: 'throttle-exhausted', at: 'test' },
      rerun: { firstReason: 'transport' },
    })
  })

  it.each(['skipped', 'pending', 'todo'])('a requested test the re-run reports %s was not observed, so the first result stands', (status) => {
    const first = firstRun()
    const meta = status === 'skipped' ? { probeServerFault: { message: 'HTTP 500' } } : {}
    const merged = merge(first, rerunOf([[A, [assertion(['A', 'stuck'], status, meta)]]]))
    expect(JSON.stringify(merged)).toBe(JSON.stringify(first))
  })

  it('a test whose file failed provisioning on both attempts stays a no-answer and keeps both reasons', () => {
    // Vitest reports a test in a file whose beforeAll threw as skipped; the
    // no-answer marker is what tells it apart from an ordinary skip.
    const first = vitestDoc([
      fileResult(A, [assertion(['A', 'passes'], 'passed')]),
      fileResult(B, [assertion(['B', 'unprovisioned'], 'skipped', noAnswer('transport'))]),
    ])
    const merged = merge(first, rerunOf([[B, [assertion(['B', 'unprovisioned'], 'skipped', noAnswer('table-active-timeout'))]]]))
    expect(verdictOf(merged, B, ['B', 'unprovisioned'])).toMatchObject({
      verdict: 'indeterminate',
      reason: { reason: 'table-active-timeout', at: 'test' },
      rerun: { firstReason: 'transport' },
    })
  })

  it.each([
    ['a plain skip', {}],
    ['a skip with the server-fault marker', { probeServerFault: { message: 'SyntaxError (HTTP 500): boom' } }],
  ])('a test whose file failed provisioning takes the re-run\'s probe decline, %s', (_, skipMeta) => {
    const first = vitestDoc([
      fileResult(A, [assertion(['A', 'passes'], 'passed')]),
      fileResult(B, [assertion(['B', 'unprovisioned'], 'skipped', noAnswer('transport'))]),
    ])
    const out = mergeRerun(first, rerunOf([[B, [assertion(['B', 'unprovisioned'], 'skipped', skipMeta)]]]), { requested: unansweredTests(first) })
    const v = verdictOf(out.doc, B, ['B', 'unprovisioned'])
    expect(v.verdict).toBe('skip')
    expect(v.probeServerFault).toEqual(skipMeta.probeServerFault)
    expect(find(out.doc, B, ['B', 'unprovisioned']).meta.indeterminate).toBeUndefined()
    expect(out).toMatchObject({ replaced: 1, again: 0, kept: 0 })
    expect([out.doc.numPassedTests, out.doc.numFailedTests, out.doc.numPendingTests]).toEqual([1, 0, 1])
  })

  it('a test that ran and got no answer keeps its first result when the re-run skips it', () => {
    const first = firstRun()
    const merged = merge(first, rerunOf([[A, [assertion(['A', 'stuck'], 'skipped')]]]))
    expect(JSON.stringify(merged)).toBe(JSON.stringify(first))
  })

  it('merges only the requested test from a re-run of its whole sequential describe', () => {
    const first = firstRun()
    const merged = merge(
      first,
      rerunOf([
        [
          C,
          [
            assertion(['C', 'one'], 'failed', SEQ),
            assertion(['C', 'two'], 'passed', SEQ),
            assertion(['C', 'inner', 'three'], 'failed', SEQ),
          ],
        ],
      ]),
    )
    expect(find(merged, C, ['C', 'two']).status).toBe('passed')
    expect(find(merged, C, ['C', 'one'])).toEqual(find(first, C, ['C', 'one']))
    expect(find(merged, C, ['C', 'inner', 'three'])).toEqual(find(first, C, ['C', 'inner', 'three']))
  })

  it('a re-run that wrote a run-level sidecar leaves the first results untouched', () => {
    const first = firstRun()
    const sidecar = { runLevel: [{ reason: 'transport', phase: 'provisioning', message: 'connect ECONNREFUSED' }] }
    const result = mergeRerun(first, rerunOf([[A, [assertion(['A', 'stuck'], 'passed')]]]), {
      requested: unansweredTests(first),
      rerunSidecar: sidecar,
    })
    expect(JSON.stringify(result.doc)).toBe(JSON.stringify(first))
    expect(result.replaced).toBe(0)
  })

  it('a requested test missing from the re-run keeps its first result, and a test nobody asked for is ignored', () => {
    const first = firstRun()
    const merged = merge(
      first,
      rerunOf([
        [A, [assertion(['A', 'passes'], 'failed'), assertion(['A', 'new'], 'passed'), assertion(['A', 'stuck'], 'passed')]],
      ]),
    )
    expect(find(merged, B, ['B', 'slow'])).toEqual(find(first, B, ['B', 'slow']))
    expect(find(merged, A, ['A', 'passes'])).toEqual(find(first, A, ['A', 'passes']))
    expect(find(merged, A, ['A', 'new'])).toBeUndefined()
    expect(merged.testResults[0].assertionResults).toHaveLength(3)
  })

  it('a requested test the re-run holds twice cannot be told apart, so its first result stands', () => {
    const first = firstRun()
    const merged = merge(first, rerunOf([[A, [assertion(['A', 'stuck'], 'passed'), assertion(['A', 'stuck'], 'failed')]]]))
    expect(find(merged, A, ['A', 'stuck'])).toEqual(find(first, A, ['A', 'stuck']))
  })

  it('a re-run answer from another file with the same name is not this test', () => {
    const first = firstRun()
    const merged = merge(first, rerunOf([[B, [assertion(['A', 'stuck'], 'passed')]]]))
    expect(find(merged, A, ['A', 'stuck'])).toEqual(find(first, A, ['A', 'stuck']))
  })

  it("keeps the document's counts and each file's status in step with what was merged", () => {
    const merged = merge(
      firstRun(),
      rerunOf([
        [A, [assertion(['A', 'stuck'], 'passed')]],
        [B, [assertion(['B', 'slow'], 'passed')]],
      ]),
    )
    expect(merged.numPassedTests).toBe(firstRun().numPassedTests + 2)
    expect(merged.numFailedTests).toBe(firstRun().numFailedTests - 2)
    // A still holds an answered fail; B now has none.
    expect(merged.testResults.find((tr) => tr.name === A).status).toBe('failed')
    expect(merged.testResults.find((tr) => tr.name === B).status).toBe('passed')
  })

  it('does not change the document it was given', () => {
    const first = firstRun()
    const before = JSON.stringify(first)
    merge(first, rerunOf([[A, [assertion(['A', 'stuck'], 'passed')]]]))
    expect(JSON.stringify(first)).toBe(before)
  })
})

describe('when the re-run does not run', () => {
  const JOB_START = 1_800_000_000_000
  const ok = { endpoint: 'http://localhost:8000', sidecar: null, jobStartMs: JOB_START }

  it('runs when every gate is clear', () => {
    expect(gate({ ...ok, doc: firstRun() })).toEqual({ run: true })
  })

  it.each([
    ['DYNAMODB_ENDPOINT is unset', { endpoint: undefined }, /DYNAMODB_ENDPOINT is not set/],
    ['no job start time was given', { jobStartMs: null }, /no job start time/],
    ['the results file is older than the job', { jobStartMs: JOB_START + 1 }, /before this job started/],
    ['the run wrote a run-level sidecar', { sidecar: { runLevel: [{ reason: 'transport', phase: 'provisioning', message: 'x' }] } }, /run-level no-answer/],
  ])('skips when %s', (_, change, why) => {
    const decision = gate({ ...ok, doc: firstRun(), ...change })
    expect(decision.run).toBe(false)
    expect(decision.reason).toMatch(why)
  })

  it('runs for an emulator run where one file failed provisioning and another provisioned', () => {
    // No sidecar: the run provisioned, so the failed file's tests carry the
    // test-level marker instead.
    const doc = vitestDoc([
      fileResult(A, [assertion(['A', 'passes'], 'passed')]),
      fileResult(B, [assertion(['B', 'one'], 'skipped', noAnswer('transport')), assertion(['B', 'two'], 'skipped', noAnswer('transport'))]),
    ])
    expect(gate({ ...ok, doc })).toEqual({ run: true })
    expect(unansweredTests(doc).map((r) => r.names)).toEqual([['B', 'one'], ['B', 'two']])
  })

  it('skips when no test got a test-level no-answer', () => {
    const doc = vitestDoc([fileResult(A, [assertion(['A', 'passes'], 'passed')])])
    expect(gate({ ...ok, doc })).toEqual({ run: false, reason: expect.stringMatching(/no test got a test-level no-answer/) })
  })

  it('skips when every test got no answer, even with no sidecar', () => {
    const doc = vitestDoc([fileResult(A, [assertion(['A', 'x'], 'failed', noAnswer('transport')), assertion(['A', 'y'], 'failed', noAnswer('transport'))])])
    expect(gate({ ...ok, doc })).toEqual({ run: false, reason: expect.stringMatching(/every test got no answer/) })
  })
})

// ── The whole script, with a fake vitest ────────────────────────────────────

const made = []
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true })
})
function workspace() {
  const dir = mkdtempSync(join(tmpdir(), 'rerun-unanswered-test-'))
  made.push(dir)
  return dir
}

// Stands in for vitest: `list` answers with the tests the pattern would pick
// out of `listing`, and `run` writes `rerun` where --outputFile says.
// `rerun` and `sidecar` may be functions of the run's files, for a fake
// whose answer differs between batches; `onSpawn` sees every call.
// `outcome`, if given, may return a spawn result for a call instead of the
// fake's usual work, to stand in for a vitest that timed out or died.
function fakeVitest({ listing, rerun = null, sidecar = null, onSpawn = () => {}, outcome = () => undefined }) {
  const calls = []
  const spawn = async (_cmd, args, opts) => {
    const verb = args[1]
    const pattern = args.find((a) => a.startsWith('--testNamePattern='))?.slice('--testNamePattern='.length)
    const files = args.slice(2).filter((a) => !a.startsWith('--'))
    calls.push({ verb, files, pattern, args, env: opts.env, timeout: opts.timeout })
    onSpawn(verb, files)
    const forced = outcome(verb, files)
    if (forced) return forced
    if (verb === 'list') {
      const json = args.find((a) => a.startsWith('--json=')).slice('--json='.length)
      const re = new RegExp(pattern)
      writeFileSync(json, JSON.stringify(listing.filter((t) => re.test(t.name)).map((t) => ({ name: t.name, file: join(opts.cwd, t.file) }))))
      return { status: 1, stdout: '', stderr: '' }
    }
    const out = args.find((a) => a.startsWith('--outputFile=')).slice('--outputFile='.length)
    const answer = typeof rerun === 'function' ? rerun(files) : rerun
    const runLevel = typeof sidecar === 'function' ? sidecar(files) : sidecar
    if (answer) writeFileSync(out, JSON.stringify(answer))
    if (runLevel) writeFileSync(join(opts.env.CONFORMANCE_RESULTS_DIR, `${opts.env.CONFORMANCE_TARGET}.indeterminate.json`), JSON.stringify(runLevel))
    return { status: 1, stdout: '', stderr: '' }
  }
  return { spawn, calls }
}

const LISTING = [
  { name: 'A > passes', file: A },
  { name: 'A > stuck', file: A },
  { name: 'A > wrong', file: A },
  { name: 'B > slow', file: B },
  { name: 'B > skips', file: B },
  { name: 'C > one', file: C },
  { name: 'C > two', file: C },
  { name: 'C > inner > three', file: C },
  { name: 'D > other', file: C },
]

describe('run', () => {
  const env = (cwd) => ({ CONFORMANCE_TARGET: 'emu', DYNAMODB_ENDPOINT: 'http://localhost:8000', PATH: process.env.PATH, HOME: cwd })

  function setUp({ doc = firstRun(), sidecar = null } = {}) {
    const cwd = workspace()
    const tmpRoot = workspace()
    const dir = join(cwd, 'results')
    const resultsFile = join(dir, 'emu.json')
    mkdirSync(dir)
    writeFileSync(resultsFile, JSON.stringify(doc, null, 2))
    if (sidecar) writeFileSync(join(dir, 'emu.indeterminate.json'), JSON.stringify(sidecar))
    return { cwd, tmpRoot, resultsFile, dir }
  }

  const options = (ws, fake, extra = {}) => ({
    cwd: ws.cwd,
    resultsFile: ws.resultsFile,
    jobStartMs: 1_800_000_000_000,
    env: env(ws.cwd),
    spawn: fake.spawn,
    tmpRoot: ws.tmpRoot,
    timeouts: { testTimeout: 30_000, hookTimeout: 180_000 },
    log: () => {},
    ...extra,
  })

  it('lists and re-runs every file once, into a temp directory, and writes the merged file in place', async () => {
    const ws = setUp()
    const rerun = rerunOf([
      [A, [assertion(['A', 'stuck'], 'passed')]],
      [B, [assertion(['B', 'slow'], 'failed', noAnswer('table-active-timeout'))]],
      [C, [assertion(['C', 'one'], 'passed', SEQ), assertion(['C', 'two'], 'passed', SEQ), assertion(['C', 'inner', 'three'], 'passed', SEQ)]],
    ])
    const fake = fakeVitest({ listing: LISTING, rerun })
    const lines = []
    // No resultsFile, as in CI: results/<CONFORMANCE_TARGET>.json under cwd.
    const { resultsFile: _, ...asInCi } = options(ws, fake, { log: (l) => lines.push(l) })
    const outcome = await run(asInCi)

    expect(fake.calls.map((c) => [c.verb, c.files])).toEqual([
      ['list', [A, B, C]],
      ['run', [A, B, C]],
    ])
    const runCall = fake.calls[1]
    const outputFile = runCall.args.find((a) => a.startsWith('--outputFile=')).slice('--outputFile='.length)
    expect(outputFile.startsWith(ws.tmpRoot)).toBe(true)
    expect(runCall.env.CONFORMANCE_RESULTS_DIR.startsWith(ws.tmpRoot)).toBe(true)
    expect(runCall.env.DYNAMODB_ENDPOINT).toBe('http://localhost:8000')
    expect(runCall.args).toContain('--reporter=json')

    const merged = JSON.parse(readFileSync(ws.resultsFile, 'utf8'))
    expect(find(merged, A, ['A', 'stuck']).status).toBe('passed')
    expect(find(merged, B, ['B', 'slow']).meta).toEqual({ ...noAnswer('table-active-timeout'), rerun: { firstReason: 'table-active-timeout' } })
    expect(find(merged, C, ['C', 'two']).status).toBe('passed')
    expect(outcome).toMatchObject({ replaced: 2, again: 1 })
    // Nothing but the results file in results/, and the temp root left empty.
    expect(readdirSync(ws.dir)).toEqual(['emu.json'])
    expect(readdirSync(ws.tmpRoot)).toEqual([])
    expect(lines.some((l) => /3 test\(s\) got no answer/.test(l))).toBe(true)
  })

  const onlyAnswered = vitestDoc([fileResult(A, [assertion(['A', 'passes'], 'passed'), assertion(['A', 'wrong'], 'failed')])])
  const allUnanswered = vitestDoc([fileResult(A, [assertion(['A', 'x'], 'failed', noAnswer('transport')), assertion(['A', 'y'], 'failed', noAnswer('transport'))])])
  it.each([
    ['DYNAMODB_ENDPOINT is unset', (ws) => ({ env: { ...env(ws.cwd), DYNAMODB_ENDPOINT: '' } }), undefined, /DYNAMODB_ENDPOINT/],
    ['no job start time was given', () => ({ jobStartMs: null }), undefined, /no job start time/],
    ['the results file is older than the job', () => ({ jobStartMs: 1_800_000_000_001 }), undefined, /before this job started/],
    ['no test got a test-level no-answer', () => ({}), onlyAnswered, /no test got a test-level no-answer/],
    ['every test got no answer, with no sidecar', () => ({}), allUnanswered, /every test got no answer/],
  ])('spawns nothing and leaves the file alone when %s', async (_, change, doc, why) => {
    const ws = setUp(doc ? { doc } : {})
    const before = readFileSync(ws.resultsFile, 'utf8')
    const fake = fakeVitest({ listing: LISTING })
    const lines = []
    await run(options(ws, fake, { log: (l) => lines.push(l), ...change(ws) }))
    expect(fake.calls).toEqual([])
    expect(readFileSync(ws.resultsFile, 'utf8')).toBe(before)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/^rerun-unanswered: skipped, /)
    expect(lines[0]).toMatch(why)
  })

  it('spawns nothing when the run wrote a run-level sidecar beside its results', async () => {
    const ws = setUp({ sidecar: { runLevel: [{ reason: 'transport', phase: 'provisioning', message: 'x' }] } })
    const before = readFileSync(ws.resultsFile, 'utf8')
    const fake = fakeVitest({ listing: LISTING })
    const lines = []
    await run(options(ws, fake, { log: (l) => lines.push(l) }))
    expect(fake.calls).toEqual([])
    expect(readFileSync(ws.resultsFile, 'utf8')).toBe(before)
    expect(lines[0]).toMatch(/run-level no-answer/)
  })

  it('leaves the file alone when the re-run writes a run-level sidecar', async () => {
    const ws = setUp()
    const before = readFileSync(ws.resultsFile, 'utf8')
    const fake = fakeVitest({
      listing: LISTING,
      rerun: rerunOf([[A, [assertion(['A', 'stuck'], 'passed')]]]),
      sidecar: { runLevel: [{ reason: 'transport', phase: 'provisioning', message: 'x' }] },
    })
    await run(options(ws, fake))
    expect(readFileSync(ws.resultsFile, 'utf8')).toBe(before)
  })

  it('leaves the file alone when the re-run writes no results', async () => {
    const ws = setUp()
    const before = readFileSync(ws.resultsFile, 'utf8')
    const fake = fakeVitest({ listing: LISTING })
    const lines = []
    await run(options(ws, fake, { log: (l) => lines.push(l) }))
    expect(readFileSync(ws.resultsFile, 'utf8')).toBe(before)
    expect(lines.some((l) => /wrote no results/.test(l))).toBe(true)
  })

  it('does not re-run a requested test the listing cannot find exactly once', async () => {
    const ws = setUp()
    const fake = fakeVitest({
      listing: LISTING.filter((t) => t.name !== 'B > slow'),
      rerun: rerunOf([[A, [assertion(['A', 'stuck'], 'passed')]], [B, [assertion(['B', 'slow'], 'passed')]]]),
    })
    const lines = []
    await run(options(ws, fake, { log: (l) => lines.push(l) }))
    // B's only requested test is not selectable, so B is not run at all, and
    // its result in the (fake) re-run output is not read.
    expect(fake.calls[1].files).toEqual([A, C])
    const merged = JSON.parse(readFileSync(ws.resultsFile, 'utf8'))
    expect(find(merged, B, ['B', 'slow'])).toEqual(find(firstRun(), B, ['B', 'slow']))
    expect(find(merged, A, ['A', 'stuck']).status).toBe('passed')
    expect(lines.some((l) => /B > slow/.test(l) && /listing/.test(l))).toBe(true)
  })
})

// ── Batches ──────────────────────────────────────────────────────────────────

// Three files with one no-answer each, and a pattern cap that fits one file's
// test but not two: three batches.
const E = 'tests/tier1/e.test.ts'
const F = 'tests/tier1/f.test.ts'
const G = 'tests/tier1/g.test.ts'
const BATCH_FILES = [E, F, G]
const batchDoc = () =>
  vitestDoc(
    BATCH_FILES.map((file, i) =>
      fileResult(file, [assertion([`S${i}`, 'answers'], 'passed'), assertion([`S${i}`, 'stuck'], 'failed', noAnswer('transport'))]),
    ),
  )
const BATCH_LISTING = BATCH_FILES.flatMap((file, i) => [
  { name: `S${i} > answers`, file },
  { name: `S${i} > stuck`, file },
])
// One stuck test's pattern is 16 bytes (^(?:S0 > stuck)$); two are 27.
const ONE_PER_BATCH = 20
const passedIn = (files) => rerunOf(files.map((file) => [file, [assertion([`S${BATCH_FILES.indexOf(file)}`, 'stuck'], 'passed')]]))

describe('batches', () => {
  it('keeps whole files together where they fit, and cuts a file that does not fit alone', () => {
    const doc = vitestDoc([
      fileResult(E, [assertion(['S0', 'a'], 'failed', noAnswer('transport')), assertion(['S0', 'b'], 'failed', noAnswer('transport'))]),
      fileResult(F, [assertion(['S1', 'c'], 'failed', noAnswer('transport'))]),
      fileResult(G, [assertion(['S2', 'x'.repeat(40)], 'failed', noAnswer('transport')), assertion(['S2', 'y'], 'passed')]),
    ])
    const units = planRerun(doc, unansweredTests(doc)).units
    const names = (limit) => {
      const { batches, tooBig } = batchesOf(doc, units, { limitBytes: limit })
      return { batches: batches.map((b) => b.map((u) => u.members.map((m) => m.join(' > ')).join())), tooBig: tooBig.length }
    }
    // Everything fits in one.
    expect(names(1000)).toEqual({ batches: [['S0 > a', 'S0 > b', 'S1 > c', 'S2 > ' + 'x'.repeat(40)]], tooBig: 0 })
    // E's two tests fit together (19 bytes) but not with F's (26); G's long
    // name (51) fits nowhere.
    expect(names(22)).toEqual({ batches: [['S0 > a', 'S0 > b'], ['S1 > c']], tooBig: 1 })
    // At 15 bytes E alone (19) does not fit, so it is split, one test per batch.
    expect(names(15)).toEqual({ batches: [['S0 > a'], ['S0 > b'], ['S1 > c']], tooBig: 1 })
  })

  it('holds no more tests in a batch than one re-run can finish below the ceiling', () => {
    const limits = { testTimeout: 30_000, hookTimeout: 180_000, ceilingMs: 20 * 60_000 }
    // 60s start-up and two 180s hooks leave 780s of the 1200s ceiling, 30s a
    // test: 25 fit below it, and a 26th would reach it.
    expect(maxTestsPerBatch(limits)).toBe(25)
    expect(maxTestsPerBatch({ ...limits, retry: 1 })).toBe(12)
    for (const retry of [0, 1, 2]) {
      const n = maxTestsPerBatch({ ...limits, retry })
      const uncapped = (k) => rerunTimeoutMs(k, { ...limits, retry, ceilingMs: Infinity })
      expect(uncapped(n)).toBeLessThan(limits.ceilingMs)
      expect(uncapped(n + 1)).toBeGreaterThanOrEqual(limits.ceilingMs)
    }
  })

  it('cuts a file into batches by test count, and never splits a sequential describe', () => {
    const doc = vitestDoc([
      fileResult(E, [1, 2, 3, 4, 5].map((i) => assertion(['S0', `t${i}`], 'failed', noAnswer('transport')))),
      fileResult(F, [1, 2, 3].map((i) => assertion(['S1', `q${i}`], 'failed', { ...SEQ, ...noAnswer('transport') }))),
    ])
    const units = planRerun(doc, unansweredTests(doc)).units
    // No hook time, so only the test count decides: 60 s start-up and 10 s a
    // test, with a ceiling just past room for `n` tests.
    const room = (n) => ({ testTimeout: 10_000, hookTimeout: 0, ceilingMs: 60_000 + n * 10_000 + 1 })
    const sizes = (limits) => {
      const { batches, tooLong } = batchesOf(doc, units, { limits })
      return { batches: batches.map((b) => b.flatMap((u) => u.members).length), tooLong: tooLong.length }
    }
    expect(sizes(null)).toEqual({ batches: [8], tooLong: 0 })
    expect(sizes(room(5))).toEqual({ batches: [5, 3], tooLong: 0 })
    expect(sizes(room(2))).toEqual({ batches: [2, 2, 1], tooLong: 1 })
  })

  it("allows for each file's setup beforeAll when it fills a batch", () => {
    // Ten files with one unanswered test each. A file adds its 180 s setup
    // hook as well as its 30 s test: 60 s start-up and the 180 s teardown,
    // then 210 s a file, so four files fit below the 1200 s ceiling and five
    // do not.
    const files = Array.from({ length: 10 }, (_, i) => `tests/tier1/f${i}.test.ts`)
    const doc = vitestDoc(files.map((f, i) => fileResult(f, [assertion([`F${i}`, 'stuck'], 'failed', noAnswer('transport'))])))
    const units = planRerun(doc, unansweredTests(doc)).units
    const limits = { testTimeout: 30_000, hookTimeout: 180_000, ceilingMs: 20 * 60_000 }
    const { batches } = batchesOf(doc, units, { limits })
    expect(batches.map((b) => b.length)).toEqual([4, 4, 2])
    expect(rerunTimeoutMs(4, { ...limits, files: 4 })).toBe(1_080_000)
    expect(rerunTimeoutMs(5, { ...limits, ceilingMs: Infinity, files: 5 })).toBe(1_290_000)
  })

  it("gives each batch's run a limit that counts its files' setup hooks", async () => {
    const cwd = workspace()
    const tmpRoot = workspace()
    mkdirSync(join(cwd, 'results'))
    const resultsFile = join(cwd, 'results', 'emu.json')
    const files = Array.from({ length: 10 }, (_, i) => `tests/tier1/f${i}.test.ts`)
    const doc = vitestDoc([
      fileResult(E, [assertion(['S0', 'answers'], 'passed')]),
      ...files.map((f, i) => fileResult(f, [assertion([`F${i}`, 'stuck'], 'failed', noAnswer('transport'))])),
    ])
    writeFileSync(resultsFile, JSON.stringify(doc))
    const fake = fakeVitest({ listing: files.map((f, i) => ({ name: `F${i} > stuck`, file: f })) })
    await run(batchOptions({ cwd, tmpRoot, resultsFile }, fake, { patternLimitBytes: 120_000, budgetMs: Infinity }))
    const runs = fake.calls.filter((c) => c.verb === 'run')
    expect(runs.map((c) => [c.files.length, c.timeout])).toEqual([
      [4, 1_080_000],
      [4, 1_080_000],
      [2, 660_000],
    ])
  })

  it('runs ~600 unanswered tests in batches none of which reaches the ceiling, and merges them all', async () => {
    const cwd = workspace()
    const tmpRoot = workspace()
    mkdirSync(join(cwd, 'results'))
    const resultsFile = join(cwd, 'results', 'emu.json')
    const names = Array.from({ length: 600 }, (_, i) => `t${i}`)
    const doc = vitestDoc([
      fileResult(E, [assertion(['S0', 'answers'], 'passed'), ...names.map((n) => assertion(['S0', n], 'failed', noAnswer('transport')))]),
    ])
    writeFileSync(resultsFile, JSON.stringify(doc))
    const fake = fakeVitest({
      listing: names.map((n) => ({ name: `S0 > ${n}`, file: E })),
      rerun: () => rerunOf([[E, names.map((n) => assertion(['S0', n], 'passed'))]]),
    })
    const ceilingMs = 20 * 60_000
    const outcome = await run(batchOptions({ cwd, tmpRoot, resultsFile }, fake, { patternLimitBytes: 120_000, ceilingMs, budgetMs: Infinity }))
    const runs = fake.calls.filter((c) => c.verb === 'run')
    expect(runs).toHaveLength(Math.ceil(600 / 25))
    for (const r of runs) expect(r.timeout).toBeLessThan(ceilingMs)
    expect(outcome).toMatchObject({ replaced: 600, kept: 0 })
  }, LARGE_RUN_MS)

  // 600 unanswered tests in one file, the run answering every one, with each
  // batch's run taking `runMs` on a fake clock.
  const largeRun = ({ runMs, onRun = () => undefined }) => {
    const cwd = workspace()
    const tmpRoot = workspace()
    mkdirSync(join(cwd, 'results'))
    const resultsFile = join(cwd, 'results', 'emu.json')
    const names = Array.from({ length: 600 }, (_, i) => `t${i}`)
    writeFileSync(
      resultsFile,
      JSON.stringify(vitestDoc([fileResult(E, [assertion(['S0', 'answers'], 'passed'), ...names.map((n) => assertion(['S0', n], 'failed', noAnswer('transport')))])])),
    )
    let clock = 0
    const fake = fakeVitest({
      listing: names.map((n) => ({ name: `S0 > ${n}`, file: E })),
      rerun: () => rerunOf([[E, names.map((n) => assertion(['S0', n], 'passed'))]]),
      onSpawn: (verb) => { if (verb === 'run') clock += runMs },
      outcome: (verb, files) => (verb === 'run' ? onRun(fake.calls.at(-1)) : undefined),
    })
    return { ws: { cwd, tmpRoot, resultsFile }, fake, now: () => clock }
  }

  it('starts every batch of 600 unanswered tests that the default budget has room for, and merges them all', async () => {
    // 24 batches of 25 at 25 s a run: ten minutes, inside the 22-minute
    // default. Reserving each batch's worst case (60 s to list and 1170 s to
    // run) before starting it let only the first four start.
    const { ws, fake, now } = largeRun({ runMs: 25_000 })
    const lines = []
    const outcome = await run(batchOptions(ws, fake, { patternLimitBytes: 120_000, budgetMs: DEFAULT_BUDGET_MS, now, log: (l) => lines.push(l) }))
    expect(fake.calls.filter((c) => c.verb === 'run')).toHaveLength(24)
    expect(outcome).toMatchObject({ batches: 24, replaced: 600, kept: 0, notStarted: 0 })
    expect(lines.some((l) => /stopped/.test(l))).toBe(false)
  }, LARGE_RUN_MS)

  it('cuts a batch\'s run to what the budget has left, and keeps its tests on their first result when the budget stops it', async () => {
    const limits = { listTimeoutMs: 60_000, testTimeout: 30_000, hookTimeout: 180_000, ceilingMs: 20 * 60_000 }
    const floorMs = minBatchStartMs(limits)
    // 60 s to list, plus 60 s start-up, two 180 s hooks and one 30 s test.
    expect(floorMs).toBe(510_000)
    // Batch 1 takes 1000 s. Batch 2 then has 700 s left (at least the
    // 510 s floor), so it starts with a 700 s limit instead of its own
    // 1170 s, and runs into it. Nothing is left for batch 3.
    const budgetMs = 1_700_000
    const { ws, fake, now } = largeRun({
      runMs: 0,
      onRun: (call) => {
        const runs = fake.calls.filter((c) => c.verb === 'run').length
        if (runs === 1) { clockAdd(1_000_000); return undefined }
        clockAdd(call.timeout)
        return { status: null, signal: 'SIGKILL', timedOut: true }
      },
    })
    let extra = 0
    const clockAdd = (ms) => { extra += ms }
    const lines = []
    const outcome = await run(batchOptions(ws, fake, { patternLimitBytes: 120_000, budgetMs, now: () => now() + extra, log: (l) => lines.push(l) }))
    const runs = fake.calls.filter((c) => c.verb === 'run')
    expect(runs).toHaveLength(2)
    expect(runs[0].timeout).toBe(1_170_000)
    expect(runs[1].timeout).toBe(700_000)
    expect(lines.some((l) => /batch 2 of 24: the re-run was stopped by the step budget after 700s, so its 25 test\(s\) keep their first result/.test(l))).toBe(true)
    expect(lines.some((l) => /stopped before batch 3 of 24: the 1700s step budget has 0s left.*550 test\(s\) keep their first result/.test(l))).toBe(true)
    expect(outcome).toMatchObject({ replaced: 25, kept: 575, notStarted: 550 })
  }, LARGE_RUN_MS)

  it('does not run a sequential describe too long for a batch of its own, and says why', async () => {
    const cwd = workspace()
    const tmpRoot = workspace()
    mkdirSync(join(cwd, 'results'))
    const resultsFile = join(cwd, 'results', 'emu.json')
    const names = Array.from({ length: 30 }, (_, i) => `q${i}`)
    const doc = vitestDoc([
      fileResult(E, [assertion(['S0', 'stuck'], 'failed', noAnswer('transport'))]),
      fileResult(F, names.map((n, i) => assertion(['S1', n], i === 0 ? 'failed' : 'passed', i === 0 ? { ...SEQ, ...noAnswer('transport') } : SEQ))),
    ])
    writeFileSync(resultsFile, JSON.stringify(doc))
    const fake = fakeVitest({
      listing: [{ name: 'S0 > stuck', file: E }, ...names.map((n) => ({ name: `S1 > ${n}`, file: F }))],
      rerun: rerunOf([[E, [assertion(['S0', 'stuck'], 'passed')]]]),
    })
    const lines = []
    const outcome = await run(batchOptions({ cwd, tmpRoot, resultsFile }, fake, { patternLimitBytes: 120_000, log: (l) => lines.push(l) }))
    expect(fake.calls.filter((c) => c.verb === 'run').map((c) => c.files)).toEqual([[E]])
    const merged = JSON.parse(readFileSync(resultsFile, 'utf8'))
    expect(JSON.stringify(find(merged, F, ['S1', 'q0']))).toBe(JSON.stringify(find(doc, F, ['S1', 'q0'])))
    expect(outcome).toMatchObject({ replaced: 1, kept: 1 })
    expect(lines.some((l) => /S1 > q0 keeps its first result; its sequential describe has 30 tests, more than the 25/.test(l))).toBe(true)
  })

  const setUpBatches = () => {
    const cwd = workspace()
    const tmpRoot = workspace()
    mkdirSync(join(cwd, 'results'))
    const resultsFile = join(cwd, 'results', 'emu.json')
    writeFileSync(resultsFile, JSON.stringify(batchDoc()))
    return { cwd, tmpRoot, resultsFile }
  }
  const batchOptions = (ws, fake, extra = {}) => ({
    cwd: ws.cwd,
    resultsFile: ws.resultsFile,
    jobStartMs: 1_800_000_000_000,
    env: { CONFORMANCE_TARGET: 'emu', DYNAMODB_ENDPOINT: 'http://localhost:8000' },
    spawn: fake.spawn,
    tmpRoot: ws.tmpRoot,
    timeouts: { testTimeout: 30_000, hookTimeout: 180_000 },
    patternLimitBytes: ONE_PER_BATCH,
    log: () => {},
    ...extra,
  })
  const stuckOf = (doc, i) => find(doc, BATCH_FILES[i], [`S${i}`, 'stuck'])

  it('lists and runs each of three batches in turn, and merges all three', async () => {
    const ws = setUpBatches()
    const fake = fakeVitest({ listing: BATCH_LISTING, rerun: passedIn })
    const outcome = await run(batchOptions(ws, fake))
    expect(fake.calls.map((c) => [c.verb, c.files])).toEqual([
      ['list', [E]], ['run', [E]],
      ['list', [F]], ['run', [F]],
      ['list', [G]], ['run', [G]],
    ])
    // Each batch ran in its own temp directory.
    const dirs = fake.calls.filter((c) => c.verb === 'run').map((c) => c.env.CONFORMANCE_RESULTS_DIR)
    expect(new Set(dirs).size).toBe(3)
    const merged = JSON.parse(readFileSync(ws.resultsFile, 'utf8'))
    for (const i of [0, 1, 2]) expect(stuckOf(merged, i).status).toBe('passed')
    expect(outcome).toMatchObject({ batches: 3, replaced: 3, kept: 0, notStarted: 0 })
    expect(readdirSync(ws.tmpRoot)).toEqual([])
  })

  it('a run-level sidecar in batch 2 leaves batch 2 untouched, and batches 1 and 3 still merge', async () => {
    const ws = setUpBatches()
    const fake = fakeVitest({
      listing: BATCH_LISTING,
      rerun: passedIn,
      sidecar: (files) => (files.includes(F) ? { runLevel: [{ reason: 'transport', phase: 'provisioning', message: 'x' }] } : null),
    })
    const lines = []
    const outcome = await run(batchOptions(ws, fake, { log: (l) => lines.push(l) }))
    const merged = JSON.parse(readFileSync(ws.resultsFile, 'utf8'))
    expect(stuckOf(merged, 0).status).toBe('passed')
    expect(stuckOf(merged, 1)).toEqual(stuckOf(batchDoc(), 1))
    expect(stuckOf(merged, 2).status).toBe('passed')
    expect(outcome).toMatchObject({ replaced: 2, kept: 1 })
    expect(lines.some((l) => /batch 2 of 3 failed as a whole/.test(l))).toBe(true)
  })

  // A batch that produces nothing to merge, one way or another. Each leaves
  // its own tests on their first result, says why, and does not stop the
  // batches after it.
  const failures = [
    ['its listing fails', (verb) => (verb === 'list' ? { status: 1, stdout: '', stderr: 'boom' } : undefined), /batch 2 of 3 could not be listed/],
    ['its run times out', (verb) => (verb === 'run' ? { status: null, signal: 'SIGKILL', timedOut: true } : undefined), /batch 2 of 3: the re-run ran past its \d+s limit and was stopped/],
    ['its run is killed by SIGKILL', (verb) => (verb === 'run' ? { status: null, signal: 'SIGKILL', error: { code: 'ETIMEDOUT' } } : undefined), /batch 2 of 3: the re-run ran past its \d+s limit/],
    ['its run is ended by a signal', (verb) => (verb === 'run' ? { status: null, signal: 'SIGSEGV' } : undefined), /batch 2 of 3: the re-run was ended by SIGSEGV/],
  ]

  it.each(failures)('when %s, a batch keeps its tests on their first result, and later batches still merge', async (_, fail, line) => {
    const ws = setUpBatches()
    const fake = fakeVitest({ listing: BATCH_LISTING, rerun: passedIn, outcome: (verb, files) => (files.includes(F) ? fail(verb) : undefined) })
    const lines = []
    const outcome = await run(batchOptions(ws, fake, { log: (l) => lines.push(l) }))
    const merged = JSON.parse(readFileSync(ws.resultsFile, 'utf8'))
    expect(JSON.stringify(stuckOf(merged, 1))).toBe(JSON.stringify(stuckOf(batchDoc(), 1)))
    expect(stuckOf(merged, 0).status).toBe('passed')
    expect(stuckOf(merged, 2).status).toBe('passed')
    expect(outcome).toMatchObject({ replaced: 2, kept: 1 })
    expect(lines.some((l) => line.test(l))).toBe(true)
  })

  it.each(failures)('when %s in every batch, the results file is byte-identical', async (_, fail) => {
    const ws = setUpBatches()
    const before = readFileSync(ws.resultsFile, 'utf8')
    const fake = fakeVitest({ listing: BATCH_LISTING, rerun: passedIn, outcome: (verb) => fail(verb) })
    const outcome = await run(batchOptions(ws, fake))
    expect(readFileSync(ws.resultsFile, 'utf8')).toBe(before)
    expect(outcome).toMatchObject({ replaced: 0, again: 0, kept: 3 })
  })

  it('runs no unit whose name pattern alone is past the limit, says so, and still merges the rest', async () => {
    const cwd = workspace()
    const tmpRoot = workspace()
    mkdirSync(join(cwd, 'results'))
    const resultsFile = join(cwd, 'results', 'emu.json')
    const long = 'x'.repeat(40)
    const doc = vitestDoc([
      fileResult(E, [assertion(['S0', 'answers'], 'passed'), assertion(['S0', 'stuck'], 'failed', noAnswer('transport'))]),
      fileResult(F, [assertion(['S1', long], 'failed', noAnswer('transport'))]),
    ])
    writeFileSync(resultsFile, JSON.stringify(doc))
    const fake = fakeVitest({
      listing: [{ name: 'S0 > stuck', file: E }, { name: `S1 > ${long}`, file: F }],
      rerun: rerunOf([[E, [assertion(['S0', 'stuck'], 'passed')]], [F, [assertion(['S1', long], 'passed')]]]),
    })
    const lines = []
    const outcome = await run(batchOptions({ cwd, tmpRoot, resultsFile }, fake, { log: (l) => lines.push(l) }))
    expect(fake.calls.filter((c) => c.verb === 'run').map((c) => c.files)).toEqual([[E]])
    const merged = JSON.parse(readFileSync(resultsFile, 'utf8'))
    expect(find(merged, E, ['S0', 'stuck']).status).toBe('passed')
    expect(JSON.stringify(find(merged, F, ['S1', long]))).toBe(JSON.stringify(find(doc, F, ['S1', long])))
    expect(outcome).toMatchObject({ replaced: 1, kept: 1 })
    expect(lines.some((l) => l.includes(`S1 > ${long} keeps its first result; its name pattern alone is past ${ONE_PER_BATCH} bytes`))).toBe(true)
  })

  it('starts no batch its spawns could not finish inside the budget, and says how many tests that leaves', async () => {
    const ws = setUpBatches()
    // Each batch's limits come to 8.5 minutes (a minute to list, 7.5 to run
    // one test); each run takes 5 on this clock. With 15 minutes, batch 2
    // starts at 5 (5 + 8.5 fits) and batch 3 would start at 10 (it does not).
    let clock = 0
    const fake = fakeVitest({ listing: BATCH_LISTING, rerun: passedIn, onSpawn: (verb) => { if (verb === 'run') clock += 5 * 60_000 } })
    const lines = []
    const outcome = await run(batchOptions(ws, fake, { budgetMs: 15 * 60_000, now: () => clock, log: (l) => lines.push(l) }))
    expect(fake.calls.filter((c) => c.verb === 'run').map((c) => c.files)).toEqual([[E], [F]])
    const merged = JSON.parse(readFileSync(ws.resultsFile, 'utf8'))
    expect(stuckOf(merged, 2)).toEqual(stuckOf(batchDoc(), 2))
    expect(outcome).toMatchObject({ replaced: 2, kept: 1, notStarted: 1 })
    expect(lines.some((l) => /stopped before batch 3 of 3.*1 test\(s\) keep their first result/.test(l))).toBe(true)
  })
})

describe('parseArgs', () => {
  it('reads the job start time from the environment, as the workflow passes it', () => {
    expect(parseArgs([], { CONFORMANCE_JOB_STARTED_AT: '1800000000000' })).toEqual({ jobStartMs: 1_800_000_000_000 })
    expect(parseArgs([], {})).toEqual({ jobStartMs: null })
    expect(parseArgs([], { CONFORMANCE_RERUN_BUDGET_MS: '60000' })).toEqual({ jobStartMs: null, budgetMs: 60_000 })
    expect(parseArgs(['--budget-ms', '5'], {})).toEqual({ jobStartMs: null, budgetMs: 5 })
  })

  it('takes --results and --job-start, the flag winning over the environment', () => {
    expect(parseArgs(['--results', 'x.json', '--job-start', '5'], { CONFORMANCE_JOB_STARTED_AT: '1' })).toEqual({
      jobStartMs: 5,
      resultsFile: 'x.json',
    })
    expect(() => parseArgs(['--results'])).toThrow(/needs a value/)
    expect(() => parseArgs(['--nope', '1'])).toThrow(/unknown argument/)
  })

  it('refuses a flag whose value is missing because the next flag took its place', () => {
    expect(() => parseArgs(['--results', '--job-start', '5'], {})).toThrow(/--results needs a value/)
    expect(() => parseArgs(['--budget-ms', '--results', 'x.json'], {})).toThrow(/--budget-ms needs a value/)
  })

  it('refuses an unknown flag even when it is given a value or comes last', () => {
    expect(() => parseArgs(['--results', 'x.json', '--budget'], {})).toThrow(/unknown argument --budget/)
    expect(() => parseArgs(['--verbose'], {})).toThrow(/unknown argument --verbose/)
  })

  it.each(['abc', '0', '-5', 'NaN', 'Infinity', ' '])('refuses a budget of "%s" from the flag and from the environment', (bad) => {
    expect(() => parseArgs(['--budget-ms', bad], {})).toThrow(/--budget-ms must be a positive number of milliseconds/)
    expect(() => parseArgs([], { CONFORMANCE_RERUN_BUDGET_MS: bad })).toThrow(/CONFORMANCE_RERUN_BUDGET_MS must be a positive number/)
  })

  it('reads an empty CONFORMANCE_RERUN_BUDGET_MS as unset', () => {
    expect(parseArgs([], { CONFORMANCE_RERUN_BUDGET_MS: '' })).toEqual({ jobStartMs: null })
  })
})
