// Running a chosen subset of the suite again, in a fresh vitest process.
//
// Shared by the two scripts that re-run tests: the cross-region sweep, which
// re-runs a split candidate against real AWS to confirm it, and the emulator
// re-run, which gives the tests that got no answer one more go. What is here
// knows nothing about either target: how to select tests by name and nothing
// else, how to ask vitest what a selection holds before running it, how to
// spawn and bound a vitest process, and how long one may take. Which
// endpoint, credentials and results directory a re-run uses stays with the
// script that calls it.

import { spawn as spawnChild } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { DEAD_ENDPOINT } from '../suite-manifest.mjs'

/**
 * An error that says which way a re-run broke. Kinds: not-found, selection,
 * not-run, timeout, budget, runner.
 */
export function rerunError(kind, message) {
  const e = new Error(message)
  e.kind = kind
  return e
}

/**
 * The error for a spawn stopped on its time limit: its own limit, or the
 * caller's budget when that ran out first (`binding`). `budgetName` names the
 * budget in the message.
 */
export function stoppedError(binding, what, timeoutMs, budgetName = 'the budget') {
  return binding === 'budget'
    ? rerunError('budget', `${what} was stopped when ${budgetName} ran out`)
    : rerunError('timeout', `${what} ran past its ${Math.round(timeoutMs / 1000)}s limit and was stopped`)
}

// A workflow command is one line; anything after a newline would be lost.
export const oneLine = (s) => String(s).replace(/\s*\n\s*/g, ' ')

// Vitest records the runner's absolute file paths, while a committed results
// file may hold them relative to the repo. Joins between the two, and across
// regions that ran in separate CI jobs, use the repo-relative path.
export function relativeTestFile(file) {
  const ix = file.lastIndexOf('/tests/')
  return ix === -1 ? file : file.slice(ix + 1)
}

/** A results file's test path relative to `cwd`, whichever way it was written. */
export function repoRelative(file, cwd = process.cwd()) {
  return isAbsolute(file) ? relative(cwd, file) : file
}

// Vitest joins a test's describe names and its own name with this when it
// matches --testNamePattern (`fullTestName` in its runner). The JSON
// reporter's `fullName` joins the same parts with a single space instead, so
// a pattern built from `fullName` matches nothing once a test sits in a
// describe block.
export const VITEST_NAME_SEPARATOR = ' > '

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function checkNames(names) {
  if (
    !Array.isArray(names) ||
    names.length === 0 ||
    names.some((n) => typeof n !== 'string' || n === '')
  ) {
    throw new Error(`cannot build a test name pattern from ${JSON.stringify(names)}`)
  }
  return names
}

/**
 * The --testNamePattern that selects one test and nothing else: its name
 * parts (describe names, outermost first, then its own) joined the way vitest
 * joins them, every character literal, anchored at both ends so a test whose
 * name merely starts or ends the same way is not selected too.
 */
export function testNamePattern(names) {
  return testNamesPattern([names])
}

/**
 * The pattern selecting several tests at once: each one's full name as an
 * anchored alternative, so the selection is exactly their union.
 */
export function testNamesPattern(namesList) {
  if (!Array.isArray(namesList) || namesList.length === 0) {
    throw new Error('cannot build a test name pattern from no tests')
  }
  const alternatives = namesList.map((names) =>
    escapeRegExp(checkNames(names).join(VITEST_NAME_SEPARATOR)),
  )
  return `^(?:${alternatives.join('|')})$`
}

// vitest's own entry point, run with this node rather than through npx.
export const vitestBin = (cwd) => join(cwd, 'node_modules', 'vitest', 'vitest.mjs')

// Spawn time limits are whole milliseconds, and at least one.
export const wholeMs = (ms) => Math.max(1, Math.floor(ms))

// How much of a command's output is kept, per stream: the end of it, which is
// where a hang or a crash shows.
const OUTPUT_TAIL_CHARS = 64 * 1024

/**
 * The last `limit` characters of a stream, decoded as UTF-8 across chunk
 * boundaries so a character split between two chunks is not garbled. Memory
 * stays within twice the limit however much is written.
 */
export function outputTail(limit = OUTPUT_TAIL_CHARS) {
  const decoder = new StringDecoder('utf8')
  let text = ''
  const trim = () => {
    if (text.length > limit) text = text.slice(-limit)
  }
  return {
    push(chunk) {
      text += decoder.write(chunk)
      if (text.length > 2 * limit) trim()
    },
    end() {
      text += decoder.end()
      trim()
      return text
    },
    get size() {
      return text.length
    },
  }
}

// Process groups started here and still running. A signal to this script
// (Ctrl-C on a local run, or a runner stopping it) does not reach them, since
// each is a group of its own, so it is passed on as a kill.
const liveGroups = new Set()
const FORWARDED_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP']
function onForwardedSignal(signal) {
  for (const pid of liveGroups) {
    try {
      process.kill(-pid, 'SIGKILL')
    } catch {
      // Already gone.
    }
  }
  liveGroups.clear()
  for (const s of FORWARDED_SIGNALS) process.removeListener(s, onForwardedSignal)
  // With the handler gone the signal's default applies again: raised once
  // more, it ends this process the conventional way.
  process.kill(process.pid, signal)
}
// Handlers are installed only while a group is running, so importing this
// module changes nothing about how the process handles signals.
function trackGroup(pid) {
  if (liveGroups.size === 0) for (const s of FORWARDED_SIGNALS) process.on(s, onForwardedSignal)
  liveGroups.add(pid)
}
function untrackGroup(pid) {
  if (!liveGroups.delete(pid)) return
  if (liveGroups.size === 0) for (const s of FORWARDED_SIGNALS) process.removeListener(s, onForwardedSignal)
}

/**
 * Run a command in its own process group and wait for it, killing the whole
 * group when `timeout` passes. spawnSync's timeout signals only the process
 * it started; vitest's forks pool leaves its worker behind as an orphan,
 * still running tests against the region's tables, and the suite's global
 * teardown never runs. Tables a killed re-run leaves are removed by the next
 * re-run's prefix sweep in that region, or by the daily orphan cleanup.
 *
 * The result is settled by the command's exit, not by its output closing: on
 * exit the timer stops and the group is killed, so nothing it started
 * outlives it, and the result resolves once the output closes or `graceMs`
 * after the exit, whichever is first. A process outside the group still
 * holding the output cannot hold the result up. Only the tail of each
 * stream is kept (outputTail).
 */
export function spawnGroup(cmd, args, { cwd, env, timeout, graceMs = 1000 } = {}) {
  return new Promise((resolvePromise) => {
    const child = spawnChild(cmd, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    const out = outputTail()
    const err = outputTail()
    child.stdout.on('data', (d) => out.push(d))
    child.stderr.on('data', (d) => err.push(d))
    let timedOutFlag = false
    let exited = null
    let settled = false
    let grace = null
    const killGroup = () => {
      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch {
        // Already gone.
      }
    }
    const timer =
      timeout === undefined
        ? null
        : setTimeout(() => {
            timedOutFlag = true
            killGroup()
          }, timeout)
    const settle = (extra = {}) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(grace)
      untrackGroup(child.pid)
      child.stdout.destroy()
      child.stderr.destroy()
      resolvePromise({
        status: exited?.status ?? null,
        signal: exited?.signal ?? null,
        stdout: out.end(),
        stderr: err.end(),
        timedOut: timedOutFlag,
        ...extra,
      })
    }
    child.on('error', (error) => settle({ error }))
    child.on('exit', (status, signal) => {
      exited = { status, signal }
      clearTimeout(timer)
      killGroup()
      grace = setTimeout(settle, graceMs)
    })
    child.on('close', (status, signal) => {
      exited ??= { status, signal }
      settle()
    })
    if (child.pid !== undefined) trackGroup(child.pid)
  })
}

// A spawn result that ended because its time ran out: it did not finish, and
// nothing it wrote can be read as complete.
export function timedOut(res) {
  return Boolean(res?.timedOut || res?.error?.code === 'ETIMEDOUT')
}

// A spawn result ended by a signal this script did not send: not a timeout,
// and not a finished run either.
export function killedBy(res) {
  return res?.signal != null && res?.status == null && !timedOut(res) ? res.signal : null
}

/**
 * Print the end of a command's output to the run log, folded into a group,
 * so a re-run that timed out or produced nothing can be looked into. The
 * output is the command's own, so workflow commands in it are switched off
 * while it prints.
 */
export function printOutputTail(label, res, { lines = 40, log = console.log } = {}) {
  const token = randomBytes(8).toString('hex')
  log(`::group::${oneLine(label)}`)
  log(`::stop-commands::${token}`)
  for (const [name, text] of [
    ['stdout', res?.stdout],
    ['stderr', res?.stderr],
  ]) {
    const tail = String(text ?? '').trimEnd().split('\n').slice(-lines)
    log(`--- last ${tail.length} line(s) of ${name} ---`)
    for (const line of tail) log(line)
  }
  log(`::${token}::`)
  log('::endgroup::')
}

/**
 * The tests a re-run would select, asked of vitest itself without running
 * any: `vitest list` with the same file filter and name pattern the re-run
 * passes (no pattern lists the whole file). Collection happens at runtime
 * (--staticParse=false) because the static parser leaves `it.each` names
 * unexpanded, so its answer can differ from what a run selects. Resolves to
 * [{ name, file }] with `file` relative to `cwd` (the repo root). `file` is
 * one test file or a list of them, so one listing can cover a whole re-run.
 *
 * Runtime collection also runs the suite's global teardown, which sweeps the
 * table namespace. A listing must never reach AWS for that, so it runs
 * against a dead endpoint with dummy credentials whatever `env` says. The
 * teardown then fails and vitest exits non-zero, but only after the listing
 * is written: the file is the signal, not the exit status.
 */
export async function listSelected({
  cwd = process.cwd(),
  env = process.env,
  file,
  pattern = null,
  vitestArgs = [],
  spawn = spawnGroup,
  tmpRoot = tmpdir(),
  timeoutMs = 60_000,
  binding = 'timeout',
  region = null,
  budgetName,
}) {
  const files = [].concat(file)
  const dir = mkdtempSync(join(tmpRoot, 'sweep-select-'))
  try {
    const listFile = join(dir, 'selected.json')
    const listEnv = {
      ...env,
      DYNAMODB_ENDPOINT: DEAD_ENDPOINT,
      AWS_ACCESS_KEY_ID: 'listing-only',
      AWS_SECRET_ACCESS_KEY: 'listing-only',
    }
    delete listEnv.AWS_SESSION_TOKEN
    delete listEnv.AWS_PROFILE
    const limit = wholeMs(timeoutMs)
    const res = await spawn(
      process.execPath,
      [
        vitestBin(cwd),
        'list',
        ...files,
        ...vitestArgs,
        '--staticParse=false',
        ...(pattern === null ? [] : [`--testNamePattern=${pattern}`]),
        `--json=${listFile}`,
      ],
      { cwd, env: listEnv, timeout: limit },
    )
    const failed = (error) => {
      printOutputTail(`vitest list ${files.join(' ')}${region ? ` in ${region}` : ''}`, res)
      return error
    }
    if (timedOut(res)) throw failed(stoppedError(binding, 'vitest list', limit, budgetName))
    const signal = killedBy(res)
    if (signal) throw failed(rerunError('runner', `vitest list was ended by ${signal}`))
    if (!existsSync(listFile)) {
      const tail = `${res?.stderr ?? ''}\n${res?.stdout ?? ''}`.trim().split('\n').slice(-5).join(' | ')
      throw failed(rerunError('runner', `vitest list produced no listing (exit ${res?.status}): ${tail}`))
    }
    return JSON.parse(readFileSync(listFile, 'utf8')).map((t) => ({
      name: t.name,
      file: relative(cwd, t.file),
    }))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/**
 * The suite's own test and hook timeouts, read from the checkout at `root` so
 * a re-run's time limit follows the suite rather than a copy of it: the test
 * timeout from its vitest config, and the hook timeout from the constant
 * src/setup.ts passes to its provisioning hook, which overrides the config's
 * hookTimeout default for that hook. Throws if either cannot be found: a
 * guessed limit could kill a healthy re-run.
 */
export function readSuiteTimeouts(root = '.') {
  const read = (file, pattern, name) => {
    const path = join(root, file)
    const m = readFileSync(path, 'utf8').match(pattern)
    if (!m) throw new Error(`${path} sets no ${name}; cannot bound a confirmation re-run`)
    return Number(m[1].replace(/_/g, ''))
  }
  return {
    testTimeout: read('vitest.config.ts', /testTimeout:\s*([\d_]+)/, 'testTimeout'),
    hookTimeout: read(
      'src/client.ts',
      /export const PROVISIONING_HOOK_TIMEOUT_MS = ([\d_]+)/,
      'PROVISIONING_HOOK_TIMEOUT_MS',
    ),
  }
}

/**
 * How long one re-run process may take: start-up, each file's setup beforeAll
 * (src/setup.ts runs once per test file) and the teardown at the suite's hook
 * timeout each, and every selected test at the test timeout for each of its
 * attempts, capped by `ceilingMs`. `files` is how many test files the process
 * runs.
 */
export function rerunTimeoutMs(testCount, { testTimeout, hookTimeout, retry = 0, ceilingMs = 20 * 60_000, files = 1 }) {
  return wholeMs(Math.min(ceilingMs, 60_000 + (files + 1) * hookTimeout + testCount * testTimeout * (retry + 1)))
}
