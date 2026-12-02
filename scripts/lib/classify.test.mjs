import { describe, expect, it } from 'vitest'
import { classifyResults } from './classify.mjs'
import { AWS_RULE, axesOf, scoreVerdicts } from './score.mjs'

// Build a minimal Vitest-shaped result document.
function doc(assertions) {
  return {
    testResults: [
      {
        name: '/repo/tests/tier1/x.test.ts',
        assertionResults: assertions.map((a, i) => ({
          title: a.title ?? `t${i}`,
          fullName: `suite ${a.title ?? `t${i}`}`,
          status: a.status,
          meta: a.meta ?? {},
        })),
      },
    ],
  }
}

describe('classifyResults', () => {
  it('classifies a passed test as pass and a genuine failure as fail', () => {
    const verdicts = classifyResults(doc([{ status: 'passed' }, { status: 'failed' }]))
    expect(verdicts.map((v) => v.verdict)).toEqual(['pass', 'fail'])
  })

  it('classifies a failed test carrying meta.indeterminate as indeterminate, not fail', () => {
    const verdicts = classifyResults(
      doc([
        {
          status: 'failed',
          meta: { indeterminate: { reason: 'gsi-consistency-timeout', at: 'test' } },
        },
        { status: 'failed' },
      ]),
    )
    expect(verdicts[0].verdict).toBe('indeterminate')
    expect(verdicts[0].reason).toEqual({ reason: 'gsi-consistency-timeout', at: 'test' })
    // The genuine failure next to it stays a fail: the two are distinguishable.
    expect(verdicts[1].verdict).toBe('fail')
  })

  it('demotes even a passed test still carrying a marker: a marked result is never an answer', () => {
    const verdicts = classifyResults(
      doc([
        {
          status: 'passed',
          meta: { indeterminate: { reason: 'transport', at: 'test' } },
        },
      ]),
    )
    expect(verdicts[0].verdict).toBe('indeterminate')
  })

  it('a run-level sidecar entry classifies every test as indeterminate, whatever its status', () => {
    const sidecar = {
      target: 'dynamodb',
      runLevel: [{ reason: 'transport', phase: 'provisioning', message: 'ECONNREFUSED' }],
    }
    const verdicts = classifyResults(
      doc([{ status: 'passed' }, { status: 'failed' }, { status: 'skipped' }]),
      sidecar,
    )
    expect(verdicts.map((v) => v.verdict)).toEqual([
      'indeterminate',
      'indeterminate',
      'indeterminate',
    ])
    expect(verdicts[0].reason.at).toBe('run')
  })

  it('reads a skipped test with the no-answer marker as a test-level no-answer, a fail on an emulator', () => {
    // An emulator run where one file's provisioning failed and another's
    // succeeded: no sidecar, and the failed file's tests reported skipped
    // with the marker (src/indeterminate-sink.ts stampProvisioningFailure).
    const marker = { indeterminate: { reason: 'transport', at: 'test' } }
    const verdicts = classifyResults(
      doc([{ status: 'passed' }, { status: 'skipped', meta: marker }, { status: 'skipped' }]),
    )
    expect(verdicts.map((v) => v.verdict)).toEqual(['pass', 'indeterminate', 'skip'])
    expect(verdicts[1].reason).toEqual({ reason: 'transport', at: 'test' })
    const counts = scoreVerdicts(verdicts)
    expect(axesOf(counts)).toEqual({ divergence: (1 / 3) * 100, coverage: (2 / 3) * 100 })
    expect(axesOf(counts, { rule: AWS_RULE })).toEqual({ divergence: null, coverage: null })
  })

  it('keeps a skipped test a skip: honest scope is not a failed observation', () => {
    const verdicts = classifyResults(
      doc([{ status: 'skipped' }, { status: 'pending' }, { status: 'todo' }]),
    )
    expect(verdicts.map((v) => v.verdict)).toEqual(['skip', 'skip', 'skip'])
  })

  it('carries the server-fault marker onto a skip whose probe declined on a crash', () => {
    const marker = { message: 'SyntaxError (HTTP 500): Unexpected token' }
    const verdicts = classifyResults(
      doc([
        { status: 'skipped', meta: { probeServerFault: marker } },
        { status: 'skipped', meta: { probeServerFault: marker } },
        { status: 'skipped' },
      ]),
    )
    expect(verdicts.map((v) => v.verdict)).toEqual(['skip', 'skip', 'skip'])
    expect(verdicts[0].probeServerFault).toEqual(marker)
    expect(verdicts[1].probeServerFault).toEqual(marker)
    // An ordinary decline adds no key at all.
    expect('probeServerFault' in verdicts[2]).toBe(false)
  })

  it('lets a run-level sidecar outrank the server-fault marker, as it outranks every status', () => {
    const verdicts = classifyResults(
      doc([{ status: 'skipped', meta: { probeServerFault: { message: 'x' } } }]),
      { runLevel: [{ reason: 'transport', phase: 'provisioning', message: 'down' }] },
    )
    expect(verdicts[0].verdict).toBe('indeterminate')
    expect('probeServerFault' in verdicts[0]).toBe(false)
  })

  it('rejects a malformed server-fault marker loudly', () => {
    expect(() => classifyResults(doc([{ status: 'skipped', meta: { probeServerFault: true } }]))).toThrow(
      /malformed probeServerFault marker/,
    )
  })

  it('reads a re-run test by its result, and lifts the first reason onto a second no-answer', () => {
    const rerun = { firstReason: 'transport' }
    const verdicts = classifyResults(
      doc([
        { status: 'passed', meta: { rerun } },
        { status: 'failed', meta: { rerun } },
        { status: 'failed', meta: { rerun, indeterminate: { reason: 'throttle-exhausted', at: 'test' } } },
        { status: 'failed', meta: { indeterminate: { reason: 'transport', at: 'test' } } },
      ]),
    )
    expect(verdicts.map((v) => v.verdict)).toEqual(['pass', 'fail', 'indeterminate', 'indeterminate'])
    expect(verdicts[0]).not.toHaveProperty('reason')
    expect(verdicts[2]).toMatchObject({ reason: { reason: 'throttle-exhausted', at: 'test' }, rerun })
    // A no-answer that was never re-run adds no key.
    expect('rerun' in verdicts[3]).toBe(false)
  })

  it('rejects a malformed re-run marker on a no-answer loudly', () => {
    const indeterminate = { reason: 'transport', at: 'test' }
    expect(() => classifyResults(doc([{ status: 'failed', meta: { indeterminate, rerun: true } }]))).toThrow(
      /malformed rerun marker/,
    )
  })

  it('an empty run-level array means a clean run, not indeterminacy', () => {
    const verdicts = classifyResults(doc([{ status: 'passed' }]), { runLevel: [] })
    expect(verdicts[0].verdict).toBe('pass')
  })

  it('lifts a well-formed observed marker onto the verdict for per-region scoring', () => {
    const rejected = {
      outcome: 'rejected',
      error: { name: 'ValidationException', message: 'must have the value of true' },
    }
    const accepted = { outcome: 'accepted', detail: 'stored, and normalised' }
    const verdicts = classifyResults(
      doc([
        { status: 'failed', meta: { observed: rejected } },
        { status: 'passed', meta: { observed: accepted } },
        { status: 'passed' },
      ]),
    )
    expect(verdicts[0]).toMatchObject({ verdict: 'fail', observed: rejected })
    expect(verdicts[1]).toMatchObject({ verdict: 'pass', observed: accepted })
    // A test that never observed a split carries no observed key at all,
    // which is what keeps score.mjs's evidence path off for it.
    expect('observed' in verdicts[2]).toBe(false)
  })

  it('rejects a malformed observed marker loudly rather than mis-scoring a region match', () => {
    // Exhaustive shape cases live with isWellFormedObservation in
    // registry.test.mjs; this proves the classifier wires the check in and
    // names the offending test.
    for (const observed of [{ outcome: 'rejected' }, 'garbage']) {
      expect(() => classifyResults(doc([{ status: 'failed', meta: { observed } }]))).toThrow(
        /malformed observed marker/,
      )
    }
  })

  it('carries file and name through for downstream joins', () => {
    const [v] = classifyResults(doc([{ status: 'passed', title: 'answers' }]))
    expect(v.file).toBe('/repo/tests/tier1/x.test.ts')
    expect(v.fullName).toBe('suite answers')
    expect(v.title).toBe('answers')
  })

  it('rejects a malformed sidecar loudly rather than classifying everything as pass', () => {
    expect(() => classifyResults(doc([{ status: 'passed' }]), 'garbage')).toThrow(
      /malformed indeterminate sidecar/,
    )
    expect(() =>
      classifyResults(doc([{ status: 'passed' }]), { runLevel: [{ phase: 'provisioning' }] }),
    ).toThrow(/without a reason/)
    expect(() => classifyResults(doc([{ status: 'passed' }]), { runLevel: 'no' })).toThrow(
      /malformed indeterminate sidecar/,
    )
  })

  it('rejects a document that is not a Vitest result', () => {
    expect(() => classifyResults({ schema: 1 })).toThrow(/missing testResults/)
    expect(() => classifyResults(null)).toThrow(/missing testResults/)
  })

  it('rejects an unrecognised status rather than guessing a bucket', () => {
    expect(() => classifyResults(doc([{ status: 'wobbly' }]))).toThrow(
      /unrecognised test status/,
    )
  })
})
