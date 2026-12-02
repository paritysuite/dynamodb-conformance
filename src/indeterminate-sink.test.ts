import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ABANDON_PROVISIONING_AFTER,
  clearIndeterminateMarker,
  clearStaleSidecar,
  noteProvisioningFailed,
  noteProvisioningSucceeded,
  provisioningAbandoned,
  recordRunLevel,
  resetSinkForTesting,
  resultSlug,
  resultsDir,
  sidecarPath,
  stampIndeterminateMarker,
  stampProvisioningFailure,
} from './indeterminate-sink.js'
import { IndeterminateError } from './indeterminate.js'

let dir: string

beforeEach(() => {
  resetSinkForTesting()
  dir = mkdtempSync(join(tmpdir(), 'indeterminate-sink-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('resultSlug', () => {
  it('mirrors the vitest config: CONFORMANCE_TARGET wins', () => {
    expect(resultSlug({ CONFORMANCE_TARGET: 'dynoxide' })).toBe('dynoxide')
  })

  it('falls back to local for an endpoint-only run and dynamodb otherwise', () => {
    expect(resultSlug({ DYNAMODB_ENDPOINT: 'http://localhost:8000' })).toBe('local')
    expect(resultSlug({})).toBe('dynamodb')
  })
})

describe('resultsDir', () => {
  it('defaults to results and honours the override', () => {
    expect(resultsDir({})).toBe('results')
    expect(resultsDir({ CONFORMANCE_RESULTS_DIR: 'ground-truth' })).toBe('ground-truth')
  })
})

describe('sidecarPath', () => {
  it('pairs the sidecar with the results file it qualifies', () => {
    expect(sidecarPath('dynamodb', 'results')).toBe('results/dynamodb.indeterminate.json')
  })
})

describe('recordRunLevel', () => {
  it('writes a sidecar carrying the run-level entry', () => {
    recordRunLevel(
      { reason: 'table-active-timeout', phase: 'provisioning', message: 'timed out' },
      { slug: 'dynamodb', dir },
    )
    const written = JSON.parse(readFileSync(sidecarPath('dynamodb', dir), 'utf8'))
    expect(written).toEqual({
      target: 'dynamodb',
      runLevel: [
        { reason: 'table-active-timeout', phase: 'provisioning', message: 'timed out' },
      ],
    })
  })

  it('keeps one entry when the same failure is recorded once per test file', () => {
    // The guarded beforeAll retries provisioning for every test file after a
    // failure, so the same run-level failure is recorded many times per run.
    for (let i = 0; i < 3; i++) {
      recordRunLevel(
        { reason: 'transport', phase: 'provisioning', message: 'ECONNREFUSED' },
        { slug: 'dynamodb', dir },
      )
    }
    const written = JSON.parse(readFileSync(sidecarPath('dynamodb', dir), 'utf8'))
    expect(written.runLevel).toHaveLength(1)
  })

  it('records nothing at all for a clean run: no file exists', () => {
    // Absence of the sidecar is the signal that nothing was absent.
    expect(existsSync(sidecarPath('dynamodb', dir))).toBe(false)
  })
})

describe('a provisioning failure in one file of a run', () => {
  const entry = { reason: 'transport' as const, phase: 'provisioning' as const, message: 'ECONNREFUSED' }
  const sidecarIn = () => sidecarPath('emu', dir)

  it('on an emulator, a later success removes the sidecar an earlier failure wrote', () => {
    recordRunLevel(entry, { slug: 'emu', dir, emulator: true })
    expect(existsSync(sidecarIn())).toBe(true)
    noteProvisioningSucceeded({ emulator: true })
    expect(existsSync(sidecarIn())).toBe(false)
  })

  it('on an emulator, a failure after a success writes no sidecar', () => {
    noteProvisioningSucceeded({ emulator: true })
    recordRunLevel(entry, { slug: 'emu', dir, emulator: true })
    expect(existsSync(sidecarIn())).toBe(false)
  })

  it('on an emulator, a run that never provisions keeps its sidecar', () => {
    for (let i = 0; i < 3; i++) recordRunLevel(entry, { slug: 'emu', dir, emulator: true })
    expect(JSON.parse(readFileSync(sidecarIn(), 'utf8'))).toEqual({ target: 'emu', runLevel: [entry] })
  })

  it('against real DynamoDB, a failure in any file keeps the sidecar, before or after a success', () => {
    recordRunLevel(entry, { slug: 'emu', dir, emulator: false })
    noteProvisioningSucceeded({ emulator: false })
    expect(JSON.parse(readFileSync(sidecarIn(), 'utf8'))).toEqual({ target: 'emu', runLevel: [entry] })

    resetSinkForTesting()
    rmSync(sidecarIn())
    noteProvisioningSucceeded({ emulator: false })
    recordRunLevel(entry, { slug: 'emu', dir, emulator: false })
    expect(JSON.parse(readFileSync(sidecarIn(), 'utf8'))).toEqual({ target: 'emu', runLevel: [entry] })
  })
})

describe('the suite config the sink relies on', () => {
  it('runs the suite in one non-isolated worker', () => {
    // provisionedOnce and writtenSidecar are module state. A success in one
    // test file can remove the sidecar a failure in another wrote only while
    // every file shares this module, so a change here would leave a run that
    // provisioned elsewhere unscored again (and break the shared table defs).
    // Read as text: importing the config would pull it and its imports into
    // the typecheck, and run its side effects here.
    const config = readFileSync(new URL('../vitest.config.ts', import.meta.url), 'utf8')
    const setting = (name: string) => config.match(new RegExp(`^\\s*${name}:\\s*([^,\\s]+),`, 'm'))?.[1]
    expect(setting('maxWorkers'), 'the sink needs every test file in one worker (maxWorkers: 1)').toBe('1')
    expect(setting('isolate'), 'the sink needs one module instance across test files (isolate: false)').toBe('false')
  })
})

describe('stampProvisioningFailure', () => {
  it('marks every test set to run in the file, nested describes included, and nothing else', () => {
    const test = (mode: string) => ({ type: 'test', mode, meta: {} as Record<string, unknown> })
    const runs = test('run')
    const nested = test('run')
    const declaredSkip = test('skip')
    const filteredOut = test('skip')
    const todo = test('todo')
    const file = {
      tasks: [
        runs,
        { type: 'suite', mode: 'run', meta: {}, tasks: [nested, declaredSkip] },
        filteredOut,
        todo,
      ],
    }
    stampProvisioningFailure(file, 'transport')
    expect(runs.meta).toEqual({ indeterminate: { reason: 'transport', at: 'test' } })
    expect(nested.meta).toEqual({ indeterminate: { reason: 'transport', at: 'test' } })
    expect(declaredSkip.meta).toEqual({})
    expect(filteredOut.meta).toEqual({})
    expect(todo.meta).toEqual({})
    expect(file.tasks[1].meta).toEqual({})
  })
})

describe('provisioningAbandoned', () => {
  it('holds off until provisioning has failed enough files running', () => {
    for (let i = 0; i < ABANDON_PROVISIONING_AFTER - 1; i++) {
      noteProvisioningFailed()
      expect(provisioningAbandoned()).toBe(false)
    }
    noteProvisioningFailed()
    expect(provisioningAbandoned()).toBe(true)
  })

  it('does not abandon a target over failures a later file recovered from', () => {
    // The per-file retry exists for exactly this: a transient fault during one
    // file's provisioning must not take out the files behind it, however many
    // separate blips a long run accumulates.
    for (let i = 0; i < ABANDON_PROVISIONING_AFTER * 3; i++) {
      noteProvisioningFailed()
      noteProvisioningSucceeded()
    }
    expect(provisioningAbandoned()).toBe(false)
  })

  it('starts counting again from zero after a recovery', () => {
    noteProvisioningFailed()
    noteProvisioningFailed()
    noteProvisioningSucceeded()
    for (let i = 0; i < ABANDON_PROVISIONING_AFTER - 1; i++) noteProvisioningFailed()
    expect(provisioningAbandoned()).toBe(false)
  })

  it('is false for a run that has never failed provisioning', () => {
    expect(provisioningAbandoned()).toBe(false)
  })
})

describe('clearStaleSidecar', () => {
  it('removes a previous run leftover and is a no-op when none exists', () => {
    recordRunLevel(
      { reason: 'transport', phase: 'provisioning', message: 'x' },
      { slug: 'dynamodb', dir },
    )
    clearStaleSidecar({ slug: 'dynamodb', dir })
    expect(existsSync(sidecarPath('dynamodb', dir))).toBe(false)
    expect(() => clearStaleSidecar({ slug: 'dynamodb', dir })).not.toThrow()
  })
})

// The attempt lifecycle the hooks in src/setup.ts must honour. The runner
// accumulates errors across retry attempts on the same task and only the
// marker's absence distinguishes "passed after a flake" from "never answered".
describe('marker hooks across attempts', () => {
  function task(): {
    meta: { indeterminate?: { reason: string; at: string } }
    result?: { state?: string; errors?: unknown[] }
  } {
    return { meta: {} }
  }

  // Errors as afterEach sees them: cloned to plain objects by the runner, so
  // build them the same way.
  const indeterminate = {
    name: 'IndeterminateError',
    reason: 'gsi-consistency-timeout',
    message: 'Timeout waiting for GSI gsi1 consistency (expected 1 items)',
  }
  const assertion = { name: 'AssertionError', message: 'expected 1 to be 2' }

  it('stamps a failing attempt whose error is indeterminate', () => {
    const t = task()
    t.result = { state: 'fail', errors: [indeterminate] }
    stampIndeterminateMarker(t as never)
    expect(t.meta.indeterminate).toEqual({ reason: 'gsi-consistency-timeout', at: 'test' })
  })

  it('stamps a failing attempt whose error is a live IndeterminateError', () => {
    const t = task()
    t.result = {
      state: 'fail',
      errors: [new IndeterminateError('table-active-timeout', 'timed out')],
    }
    stampIndeterminateMarker(t as never)
    expect(t.meta.indeterminate).toEqual({ reason: 'table-active-timeout', at: 'test' })
  })

  it('stamps a failing attempt on a raw retry-exhausted throttle', () => {
    const t = task()
    t.result = {
      state: 'fail',
      errors: [{ name: 'ThrottlingException', message: 'Rate exceeded' }],
    }
    stampIndeterminateMarker(t as never)
    expect(t.meta.indeterminate).toEqual({ reason: 'throttle-exhausted', at: 'test' })
  })

  it('does not stamp a genuine assertion failure', () => {
    const t = task()
    t.result = { state: 'fail', errors: [assertion] }
    stampIndeterminateMarker(t as never)
    expect(t.meta.indeterminate).toBeUndefined()
  })

  it('judges the current attempt only: a real failure after an indeterminate one is a fail', () => {
    // Attempt 1 timed out, attempt 2 failed a real assertion. The runner keeps
    // both errors; only the last (current) one may drive the marker.
    const t = task()
    t.result = { state: 'fail', errors: [indeterminate, assertion] }
    stampIndeterminateMarker(t as never)
    expect(t.meta.indeterminate).toBeUndefined()
  })

  it('a test that times out then passes on retry ends with an empty meta', () => {
    // The sharpest edge in the design: task.meta outlives a retry, and the
    // ground-truth job retries. A stale marker here would silently demote a
    // healthy test out of the denominator.
    const t = task()

    // Attempt 1: fails with an indeterminate error; afterEach stamps it.
    clearIndeterminateMarker(t as never)
    t.result = { state: 'fail', errors: [indeterminate] }
    stampIndeterminateMarker(t as never)
    expect(t.meta.indeterminate).toBeDefined()

    // Attempt 2: beforeEach clears the marker; the test passes (the runner
    // keeps attempt 1's error on the task but flips the state to pass).
    clearIndeterminateMarker(t as never)
    t.result = { state: 'pass', errors: [indeterminate] }
    stampIndeterminateMarker(t as never)
    expect(t.meta).toEqual({})
  })

  it('never stamps a passing attempt', () => {
    const t = task()
    t.result = { state: 'pass' }
    stampIndeterminateMarker(t as never)
    expect(t.meta.indeterminate).toBeUndefined()
  })
})
