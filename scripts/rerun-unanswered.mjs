#!/usr/bin/env node
/**
 * Re-run, once, the tests an emulator run got no answer to, and fold the
 * answers back into the run's own results file.
 *
 * A test-level no-answer (a timeout, a transport fault, throttling that
 * outlasted the retries) counts as a fail on an emulator. Some of those are
 * the CI machine's doing rather than the target's, so each gets one more go in
 * a fresh vitest process straight after the run. A test that answers this time
 * takes the new answer; one that gets no answer again stays a no-answer, and
 * keeps both reasons.
 *
 * What the merge does with each requested test:
 *   - the re-run passed, or failed with an answer: that result replaces the
 *     first, and its `meta.rerun` records `{ firstReason }`, the reason the
 *     first attempt got no answer;
 *   - the re-run got no answer again: the re-run's result replaces the first,
 *     so `meta.indeterminate` holds the second reason and `meta.rerun` the
 *     first. Both markers together read as "no answer on both attempts";
 *   - the re-run skipped it (a probe declined this time), lacks it, holds it
 *     twice, or failed as a whole (a run-level sidecar): the test was not
 *     observed, so its first result stands untouched.
 * A test that never started, because a beforeAll above it failed or ran out
 * of time (provisioning included), is reported skipped but carries the
 * no-answer marker (src/indeterminate-sink.ts), so it is requested and merged
 * like any other no-answer. It never reached its capability probe, so if the
 * probe declines on the re-run, the re-run's skip replaces it.
 * Tests nobody asked for are ignored, and every other test in the file is left
 * exactly as it was.
 *
 * A test inside a describe marked `{ meta: { sequential: true } }` depends on
 * the state its earlier siblings leave, so it is re-run with the rest of that
 * describe, and only the requested tests are merged back. Vitest copies a
 * describe's meta onto every test in it and the JSON reporter writes it out,
 * so the first run's own results say which tests are in such a describe.
 *
 * It does nothing, and says why in one line, unless all of these hold:
 * DYNAMODB_ENDPOINT is set (an emulator run), the results file was started in
 * this job (its startTime is not earlier than the job start time passed in,
 * since the checkout holds the previous run's committed file), the run wrote
 * no run-level sidecar, at least one test got a test-level no-answer, and not
 * every test did.
 *
 * The tests run in batches, one after another, each small enough that its name
 * pattern fits in one command-line argument and that its time limit
 * (rerunTimeoutMs, which allows for each file's setup beforeAll) stays below
 * the ceiling, so no batch is stopped for running
 * as long as it was expected to: whole files together where they fit, a file's
 * tests split across batches where one file alone does not, and a sequential
 * describe never split (one too long for a batch of its own is not re-run).
 * Each batch is listed, run and merged on its own, so a batch that fails as a
 * whole (a run-level sidecar, a timeout) leaves only its own tests with their
 * first result.
 *
 * A batch starts while enough of the step's budget is left to list it and
 * re-run one test (minBatchStartMs). Its run is bounded by its own
 * rerunTimeoutMs or by what is left of the budget after listing, whichever is
 * less, so a batch can be stopped by the budget; its tests then keep their
 * first result, as after any timeout, and the log says the budget stopped it.
 * The tests in batches never started keep their first result too, and the log
 * says how many.
 *
 * The re-run writes only to temp directories: its results via --outputFile
 * and its sidecar via CONFORMANCE_RESULTS_DIR, because any results/<name>.json
 * is published as a target. After each batch the merged file is written beside
 * the original and renamed over it, so a re-run that dies part way leaves the
 * results as the last finished batch left them.
 *
 *   node scripts/rerun-unanswered.mjs [--results <path>] [--job-start <epoch ms>]
 *                                     [--budget-ms <ms>]
 *
 * --results defaults to results/<CONFORMANCE_TARGET>.json, --job-start to
 * CONFORMANCE_JOB_STARTED_AT, and --budget-ms to CONFORMANCE_RERUN_BUDGET_MS or
 * DEFAULT_BUDGET_MS.
 */

import { existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative } from 'node:path'
import { classifyResults } from './lib/classify.mjs'
import { resultTargetFrom } from './lib/result-target.mjs'
import { isRunUnanswered, scoreVerdicts } from './lib/score.mjs'
import {
  VITEST_NAME_SEPARATOR,
  killedBy,
  listSelected,
  oneLine,
  printOutputTail,
  readSuiteTimeouts,
  relativeTestFile,
  rerunTimeoutMs,
  spawnGroup,
  testNamesPattern,
  timedOut,
  vitestBin,
  wholeMs,
} from './lib/vitest-subset.mjs'

// Linux caps one command-line argument at 128 KiB, and a batch's name pattern
// is one argument, so batches are cut to keep each pattern under this.
export const PATTERN_LIMIT_BYTES = 120_000

// The whole step's time, inside the workflow's 25-minute timeout on the step.
export const DEFAULT_BUDGET_MS = 22 * 60_000

/**
 * The least budget worth starting a batch with: its listing, plus a re-run of
 * a single test in a single file (start-up, that file's beforeAll and the
 * teardown at the hook timeout, and one test at the test timeout for each
 * attempt). With less than
 * that, a slow target could not answer even one test before the budget ran
 * out, so starting would spend the time and merge nothing.
 */
export function minBatchStartMs({ listTimeoutMs, testTimeout, hookTimeout, retry = 0, ceilingMs }) {
  return listTimeoutMs + rerunTimeoutMs(1, { testTimeout, hookTimeout, retry, ceilingMs, files: 1 })
}

const say = (line) => `rerun-unanswered: ${line}`

// A test file as a results document names it: absolute from a fresh run,
// repo-relative in a committed file. Both read as repo-relative.
function fileOf(name, cwd = process.cwd()) {
  if (!isAbsolute(name)) return name
  return name.includes('/tests/') ? relativeTestFile(name) : relative(cwd, name)
}

const namesOf = (ar) => [...(ar.ancestorTitles ?? []), ar.title]
const keyOf = (file, names) => `${file}\n${JSON.stringify(names)}`
const joined = (names) => names.join(VITEST_NAME_SEPARATOR)

// Every assertion in a document, in order, beside its verdict. classifyResults
// yields one verdict per assertion in document order, so the two line up.
function assertionsOf(doc, sidecar = null, cwd) {
  const verdicts = classifyResults(doc, sidecar)
  const out = []
  let i = 0
  doc.testResults.forEach((tr, ti) => {
    const file = fileOf(tr.name, cwd)
    ;(tr.assertionResults ?? []).forEach((ar, ai) => {
      out.push({ ti, ai, file, ar, names: namesOf(ar), verdict: verdicts[i++] })
    })
  })
  return out
}

const isTestLevelNoAnswer = (v) => v.verdict === 'indeterminate' && v.reason?.at === 'test'

/**
 * The tests a re-run asks for: every test-level no-answer in the first run,
 * as { file, names, firstReason, sequential }.
 */
export function unansweredTests(doc, { cwd } = {}) {
  return assertionsOf(doc, null, cwd)
    .filter((a) => isTestLevelNoAnswer(a.verdict))
    .map((a) => ({
      file: a.file,
      names: a.names,
      firstReason: a.verdict.reason.reason,
      sequential: a.ar.meta?.sequential === true,
    }))
}

/**
 * What to re-run. Each requested test is a unit of its own, except one in a
 * sequential describe, whose unit is that whole describe: the outermost
 * describe around it in which every test carries the marker. Requested tests
 * sharing a describe share a unit.
 *
 * Returns { units: [{ file, members: [names], requested: [names] }],
 * selection: [{ file, names }] in document order, files, pattern }.
 */
export function planRerun(doc, requested, { cwd } = {}) {
  const all = assertionsOf(doc, null, cwd)
  const units = new Map()
  for (const req of requested) {
    let members = [req.names]
    if (req.sequential) {
      const inFile = all.filter((a) => a.file === req.file)
      const ancestors = req.names.slice(0, -1)
      for (let k = 1; k <= ancestors.length; k++) {
        const prefix = JSON.stringify(ancestors.slice(0, k))
        const under = inFile.filter((a) => JSON.stringify(a.names.slice(0, k)) === prefix && a.names.length > k)
        if (under.every((a) => a.ar.meta?.sequential === true)) {
          members = under.map((a) => a.names)
          break
        }
      }
    }
    const id = keyOf(req.file, members.length === 1 ? members[0] : members.map(joined))
    const unit = units.get(id) ?? { file: req.file, members, requested: [] }
    unit.requested.push(req.names)
    units.set(id, unit)
  }
  return { units: [...units.values()], ...selectionOf(doc, [...units.values()], cwd) }
}

/** The selection, files and pattern for a set of units, in document order. */
export function selectionOf(doc, units, cwd) {
  const wanted = new Set(units.flatMap((u) => u.members.map((m) => keyOf(u.file, m))))
  const selection = assertionsOf(doc, null, cwd)
    .filter((a) => wanted.delete(keyOf(a.file, a.names)))
    .map((a) => ({ file: a.file, names: a.names }))
  const files = [...new Set(selection.map((s) => s.file))]
  return {
    selection,
    files,
    pattern: selection.length === 0 ? null : testNamesPattern(selection.map((s) => s.names)),
  }
}

/**
 * Whether a re-run of `tests` tests across `files` files has its full
 * rerunTimeoutMs estimate below the ceiling. A batch past this would have its
 * limit cut to the ceiling, and a batch stopped at its limit keeps every test
 * on its first result, the answered ones included.
 */
export function fitsBelowCeiling(tests, files, { testTimeout, hookTimeout, retry = 0, ceilingMs }) {
  return rerunTimeoutMs(tests, { testTimeout, hookTimeout, retry, ceilingMs: Infinity, files }) < ceilingMs
}

/** The most tests a batch of `files` files may select and stay below the ceiling. */
export function maxTestsPerBatch(limits, files = 1) {
  let n = 0
  while (n < 1_000_000 && fitsBelowCeiling(n + 1, files, limits)) n++
  return n
}

/**
 * Cut units into batches whose name pattern stays within `limitBytes` and,
 * given `limits` (the suite's timeouts, retry and ceiling), whose time limit
 * for their tests and files stays below the ceiling: whole files together
 * where they fit, a file's units apart where the file alone does not. A unit
 * (one test, or a whole sequential describe) is never split; one whose
 * pattern is too big even alone is returned in `tooBig`, and one too long for
 * a batch of its own in `tooLong`. Neither is run.
 */
export function batchesOf(doc, units, { limitBytes = PATTERN_LIMIT_BYTES, limits = null, cwd } = {}) {
  const patternFits = (us) => Buffer.byteLength(selectionOf(doc, us, cwd).pattern) <= limitBytes
  const countFits = (us) => {
    if (!limits) return true
    const { selection, files } = selectionOf(doc, us, cwd)
    return fitsBelowCeiling(selection.length, files.length, limits)
  }
  const fits = (us) => us.length > 0 && countFits(us) && patternFits(us)
  const byFile = new Map()
  for (const u of units) byFile.set(u.file, [...(byFile.get(u.file) ?? []), u])
  const batches = []
  const tooBig = []
  const tooLong = []
  let current = []
  const close = () => {
    if (current.length > 0) batches.push(current)
    current = []
  }
  for (const group of byFile.values()) {
    if (fits([...current, ...group])) {
      current.push(...group)
    } else if (fits(group)) {
      close()
      current = [...group]
    } else {
      for (const u of group) {
        if (!patternFits([u])) tooBig.push(u)
        else if (!countFits([u])) tooLong.push(u)
        else if (fits([...current, u])) current.push(u)
        else {
          close()
          current = [u]
        }
      }
    }
  }
  close()
  return { batches, tooBig, tooLong }
}

// Whether a requested test is one of the requested tests of these units.
const requestedIn = (units) => (r) =>
  units.some((u) => u.requested.some((n) => keyOf(u.file, n) === keyOf(r.file, r.names)))

function runLevelOf(sidecar) {
  return Array.isArray(sidecar?.runLevel) && sidecar.runLevel.length > 0
}

/**
 * Whether to re-run at all. Returns { run: true } or { run: false, reason }.
 * `endpoint` is DYNAMODB_ENDPOINT, `sidecar` the first run's run-level
 * sidecar (or null), `jobStartMs` when this job started.
 */
export function gate({ endpoint, sidecar, doc, jobStartMs }) {
  const no = (reason) => ({ run: false, reason })
  if (!endpoint) return no('DYNAMODB_ENDPOINT is not set, so this is not an emulator run')
  if (!Number.isFinite(jobStartMs)) {
    return no('no job start time was given (CONFORMANCE_JOB_STARTED_AT or --job-start)')
  }
  if (!Number.isFinite(doc?.startTime)) return no('the results file records no startTime')
  if (doc.startTime < jobStartMs) {
    return no(
      `the results file was started at ${new Date(doc.startTime).toISOString()}, ` +
        `before this job started at ${new Date(jobStartMs).toISOString()}, so it is not this job's`,
    )
  }
  if (runLevelOf(sidecar)) return no('the run wrote a run-level no-answer, which is not re-run')
  const verdicts = classifyResults(doc, null)
  if (!verdicts.some(isTestLevelNoAnswer)) return no('no test got a test-level no-answer')
  if (isRunUnanswered(scoreVerdicts(verdicts))) {
    return no('every test got no answer, so the run is not scored and is not re-run')
  }
  return { run: true }
}

// The document-level count each status is tallied under.
const COUNT_FOR = { passed: 'numPassedTests', failed: 'numFailedTests', skipped: 'numPendingTests', pending: 'numPendingTests', todo: 'numTodoTests' }

function moveCount(doc, from, to) {
  const a = COUNT_FOR[from]
  const b = COUNT_FOR[to]
  if (a === b) return
  if (typeof doc[a] === 'number') doc[a]--
  if (typeof doc[b] === 'number') doc[b]++
}

/**
 * Merge a re-run's results into the first run's. Pure: returns a new document
 * and leaves both inputs alone.
 *
 * `requested` is unansweredTests(first), or the part of it that was re-run;
 * `rerunSidecar` is the run-level sidecar the re-run wrote, or null.
 * Returns { doc, replaced, again, kept }: tests that got an answer this time,
 * tests that got no answer again, and tests left as they were.
 */
export function mergeRerun(first, rerun, { requested, rerunSidecar = null, cwd } = {}) {
  const doc = structuredClone(first)
  const untouched = { doc, replaced: 0, again: 0, kept: requested.length }
  const rerunAssertions = assertionsOf(rerun, rerunSidecar, cwd)
  if (runLevelOf(rerunSidecar) || rerunAssertions.some((a) => a.verdict.reason?.at === 'run')) return untouched

  const byKey = new Map()
  for (const a of rerunAssertions) {
    const key = keyOf(a.file, a.names)
    byKey.set(key, [...(byKey.get(key) ?? []), a])
  }
  const asked = new Map(requested.map((r) => [keyOf(r.file, r.names), r]))

  let replaced = 0
  let again = 0
  const touchedFiles = new Set()
  for (const a of assertionsOf(first, null, cwd)) {
    const key = keyOf(a.file, a.names)
    const req = asked.get(key)
    if (!req || !isTestLevelNoAnswer(a.verdict)) continue
    const matches = byKey.get(key) ?? []
    if (matches.length !== 1) continue
    const [next] = matches
    // Read by verdict, not status: a test that never started because a
    // beforeAll above it failed is reported skipped, but its marker makes it
    // a no-answer. Such a test never ran its capability probe, so a skip on
    // the re-run is the first answer about scope it has had, and it is taken,
    // server-fault marker and all. A test that ran and got no answer keeps
    // its first result when the re-run skips it.
    const unstarted = a.ar.status === 'skipped'
    if (next.verdict.verdict === 'skip' && !unstarted) continue
    if (next.verdict.verdict === 'indeterminate') again++
    else replaced++
    doc.testResults[a.ti].assertionResults[a.ai] = {
      ...next.ar,
      meta: { ...next.ar.meta, rerun: { firstReason: req.firstReason } },
    }
    moveCount(doc, a.ar.status, next.ar.status)
    touchedFiles.add(a.ti)
  }

  for (const ti of touchedFiles) {
    const tr = doc.testResults[ti]
    if (tr.status !== 'passed' && tr.status !== 'failed') continue
    const failing = tr.assertionResults.some((ar) => ar.status === 'failed') || Boolean(tr.message)
    tr.status = failing ? 'failed' : 'passed'
  }
  if (touchedFiles.size > 0 && typeof doc.success === 'boolean') {
    doc.success = doc.numFailedTests === 0 && doc.testResults.every((tr) => tr.status !== 'failed')
  }
  return { doc, replaced, again, kept: requested.length - replaced - again }
}

// Write `text` to `path` by way of a temp file beside it, so a reader never
// sees half a file and a process that dies part way leaves the old one.
function writeAtomically(path, text) {
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.tmp`)
  try {
    writeFileSync(tmp, text)
    renameSync(tmp, path)
  } finally {
    rmSync(tmp, { force: true })
  }
}

function readSidecarIn(dir) {
  const found = readdirSync(dir).filter((f) => f.endsWith('.indeterminate.json'))
  if (found.length === 0) return null
  return JSON.parse(readFileSync(join(dir, found[0]), 'utf8'))
}

/**
 * The whole step. Everything a test needs to replace is injectable: `spawn`
 * stands in for vitest, `tmpRoot` for the temp directory, `log` for the run
 * log. Resolves to a summary; never throws for a decision not to re-run.
 */
export async function run({
  cwd = process.cwd(),
  env = process.env,
  resultsFile = join(cwd, 'results', `${resultTargetFrom(env)}.json`),
  jobStartMs = null,
  spawn = spawnGroup,
  tmpRoot = tmpdir(),
  timeouts = null,
  listTimeoutMs = 60_000,
  ceilingMs = 20 * 60_000,
  budgetMs = DEFAULT_BUDGET_MS,
  patternLimitBytes = PATTERN_LIMIT_BYTES,
  now = Date.now,
  log = console.log,
} = {}) {
  const started = now()
  const skip = (reason) => {
    log(say(`skipped, ${reason}`))
    return { skipped: reason }
  }
  if (!existsSync(resultsFile)) return skip(`there is no results file at ${resultsFile}`)
  const text = readFileSync(resultsFile, 'utf8')
  const first = JSON.parse(text)
  const sidecarFile = join(dirname(resultsFile), `${basename(resultsFile, '.json')}.indeterminate.json`)
  const sidecar = existsSync(sidecarFile) ? JSON.parse(readFileSync(sidecarFile, 'utf8')) : null

  const decision = gate({ endpoint: env.DYNAMODB_ENDPOINT, sidecar, doc: first, jobStartMs })
  if (!decision.run) return skip(decision.reason)

  const limits = timeouts ?? readSuiteTimeouts(join(cwd, 'vitest.config.ts'))
  const retry = Number(env.CONFORMANCE_RETRY ?? 0)
  const timeLimits = { ...limits, retry, ceilingMs }
  const requested = unansweredTests(first, { cwd })
  const plan = planRerun(first, requested, { cwd })
  const { batches, tooBig, tooLong } = batchesOf(first, plan.units, { limitBytes: patternLimitBytes, limits: timeLimits, cwd })
  log(
    say(
      `${requested.length} test(s) got no answer in ${new Set(requested.map((r) => r.file)).size} file(s); ` +
        `re-running them once, in ${batches.length} batch(es)`,
    ),
  )
  for (const u of tooBig) {
    for (const names of u.requested) log(say(`${u.file}: ${joined(names)} keeps its first result; its name pattern alone is past ${patternLimitBytes} bytes`))
  }
  for (const u of tooLong) {
    for (const names of u.requested) {
      log(
        say(
          `${u.file}: ${joined(names)} keeps its first result; its sequential describe has ${u.members.length} tests, ` +
            `more than the ${maxTestsPerBatch(timeLimits)} one re-run can finish inside its ${Math.round(ceilingMs / 1000)}s limit`,
        ),
      )
    }
  }

  const indent = text.startsWith('{\n') ? 2 : undefined
  let doc = first
  let replaced = 0
  let again = 0
  let notStarted = 0
  const floorMs = minBatchStartMs({ listTimeoutMs, ...limits, retry, ceilingMs })
  const budgetLeft = () => budgetMs - (now() - started)

  for (const [i, batchUnits] of batches.entries()) {
    const label = `batch ${i + 1} of ${batches.length}`
    const batchTests = requested.filter(requestedIn(batchUnits))
    const planned = selectionOf(first, batchUnits, cwd)
    if (budgetLeft() < floorMs) {
      notStarted = batches.slice(i).reduce((n, us) => n + requested.filter(requestedIn(us)).length, 0)
      log(
        say(
          `stopped before ${label}: the ${Math.round(budgetMs / 1000)}s step budget has ${Math.round(budgetLeft() / 1000)}s left, ` +
            `less than the ${Math.round(floorMs / 1000)}s needed to list a batch and re-run one test, ` +
            `so ${notStarted} test(s) keep their first result`,
        ),
      )
      break
    }
    const outcome = await runBatch({ first, batchUnits, batchTests, planned, label, cwd, env, spawn, tmpRoot, listTimeoutMs, limits, retry, ceilingMs, budgetLeft, log })
    if (!outcome) continue
    const merged = mergeRerun(doc, outcome.rerun, { requested: outcome.tests, rerunSidecar: outcome.sidecar, cwd })
    if (merged.replaced + merged.again > 0) {
      doc = merged.doc
      replaced += merged.replaced
      again += merged.again
      writeAtomically(resultsFile, JSON.stringify(doc, null, indent))
    } else if (runLevelOf(outcome.sidecar)) {
      log(say(`${label} failed as a whole (a run-level no-answer), so its ${outcome.tests.length} test(s) keep their first result`))
    }
  }

  const kept = requested.length - replaced - again
  log(say(`${replaced} answered this time, ${again} got no answer again, ${kept} kept their first result`))
  return { replaced, again, kept, notStarted, batches: batches.length }
}

// One batch: list it, drop any unit the listing does not select exactly
// once, run the rest, and read back what the run wrote. Resolves to
// { rerun, sidecar, tests } or null when the batch produced nothing to merge,
// having logged why.
async function runBatch({ first, batchUnits, batchTests, planned, label, cwd, env, spawn, tmpRoot, listTimeoutMs, limits, retry, ceilingMs, budgetLeft = () => Infinity, log }) {
  let listed
  try {
    listed = await listSelected({ cwd, env, file: planned.files, pattern: planned.pattern, spawn, tmpRoot, timeoutMs: listTimeoutMs })
  } catch (e) {
    log(say(`${label} could not be listed (${oneLine(e.message)}), so its ${batchTests.length} test(s) keep their first result`))
    return null
  }
  // A unit runs only if every test in it is selected exactly once in its own
  // file; tests the pattern also picks up elsewhere run and are ignored.
  const timesListed = (file, names) => listed.filter((t) => t.file === file && t.name === joined(names)).length
  const units = batchUnits.filter((u) => {
    const missing = u.members.filter((m) => timesListed(u.file, m) !== 1)
    if (missing.length === 0) return true
    for (const names of u.requested) {
      log(say(`${u.file}: ${joined(names)} keeps its first result; the listing does not select ${missing.map(joined).join(', ')} exactly once`))
    }
    return false
  })
  if (units.length === 0) return null
  const { selection, files, pattern } = selectionOf(first, units, cwd)
  const tests = batchTests.filter(requestedIn(units))

  const dir = mkdtempSync(join(tmpRoot, 'rerun-unanswered-'))
  try {
    const outputFile = join(dir, 'rerun.json')
    // The batch's own limit, or what the step budget has left, if less.
    const ownLimit = rerunTimeoutMs(selection.length, { ...limits, retry, ceilingMs, files: files.length })
    const left = budgetLeft()
    if (left < 1) {
      log(say(`${label}: the step budget ran out while it was listed, so its ${tests.length} test(s) keep their first result`))
      return null
    }
    const timeout = Math.min(ownLimit, wholeMs(left))
    const res = await spawn(
      process.execPath,
      [vitestBin(cwd), 'run', ...files, `--testNamePattern=${pattern}`, '--reporter=json', `--outputFile=${outputFile}`],
      { cwd, env: { ...env, CONFORMANCE_RESULTS_DIR: dir }, timeout },
    )
    const keepFirst = (why) => {
      printOutputTail(`the re-run, ${label}`, res, { log })
      log(say(`${label}: ${why}, so its ${tests.length} test(s) keep their first result`))
      return null
    }
    if (timedOut(res)) {
      return keepFirst(
        timeout < ownLimit
          ? `the re-run was stopped by the step budget after ${Math.round(timeout / 1000)}s`
          : `the re-run ran past its ${Math.round(timeout / 1000)}s limit and was stopped`,
      )
    }
    const signal = killedBy(res)
    if (signal) return keepFirst(`the re-run was ended by ${signal}`)
    if (!existsSync(outputFile)) return keepFirst(`the re-run wrote no results (exit ${res?.status})`)
    return { rerun: JSON.parse(readFileSync(outputFile, 'utf8')), sidecar: readSidecarIn(dir), tests }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const FLAGS = new Set(['--results', '--job-start', '--budget-ms'])

// A budget that is not a positive number would never stop a batch (NaN
// compares false), so it is refused rather than read.
function budgetFrom(text, source) {
  const ms = Number(text)
  if (text.trim() === '' || !Number.isFinite(ms) || ms <= 0) {
    throw new Error(`${source} must be a positive number of milliseconds, not "${text}"`)
  }
  return ms
}

export function parseArgs(argv, env = process.env) {
  const args = { jobStartMs: env.CONFORMANCE_JOB_STARTED_AT ? Number(env.CONFORMANCE_JOB_STARTED_AT) : null }
  if (env.CONFORMANCE_RERUN_BUDGET_MS) {
    args.budgetMs = budgetFrom(env.CONFORMANCE_RERUN_BUDGET_MS, 'CONFORMANCE_RERUN_BUDGET_MS')
  }
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]
    if (!FLAGS.has(flag)) throw new Error(`unknown argument ${flag}`)
    const value = argv[++i]
    if (value === undefined || value.startsWith('--')) throw new Error(`${flag} needs a value`)
    if (flag === '--results') args.resultsFile = value
    else if (flag === '--job-start') args.jobStartMs = Number(value)
    else args.budgetMs = budgetFrom(value, '--budget-ms')
  }
  return args
}

if (import.meta.url === `file://${process.argv[1]}`) {
  Promise.resolve().then(() => run(parseArgs(process.argv.slice(2)))).catch((e) => {
    // The first results are still in place; the step is allowed to fail, and
    // this says why in the log.
    console.log(`::warning title=Re-run of unanswered tests::${oneLine(e.message)}`)
    process.exit(1)
  })
}
