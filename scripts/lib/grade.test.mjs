import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AWS_RULE, EMULATOR_RULE, axesOf, isRunUnanswered, scoreVerdicts } from './score.mjs'
import { classifyResults } from './classify.mjs'
import { describe, expect, it } from 'vitest'
import {
  BASELINE_GRADE,
  BASELINE_LABEL,
  A_PLUS,
  COVERAGE_DIVISOR,
  GRADE_BANDS,
  GRADING_CRITERIA_EFFECTIVE,
  GRADING_VERSION,
  GRADING_VERSION_EFFECTIVE,
  REGIONAL_CAUSE,
  effectiveOf,
  compareGrades,
  gradeOf,
  regionalClauseOf,
  regionalGapOf,
  regionalLetterOf,
} from './grade.mjs'

describe('gradeOf', () => {
  it('grades zero divergence at full coverage A+', () => {
    expect(gradeOf(0, 100)).toEqual({
      letter: 'A+',
      qualifier: 'no divergence',
      band: 'pass',
      capped: false,
      capAt: null,
    })
    // Both halves are exact. A divergence that rounds to 0.0% is not zero, and
    // a target one test short of the suite does not print 100.0% coverage.
    expect(gradeOf(0.04, 100).letter).toBe('A')
    expect(gradeOf(0, 99.9)).toMatchObject({ letter: 'A', capped: true })
  })

  it('letters follow the published divergence bands at full coverage', () => {
    expect(gradeOf(1.8, 100).letter).toBe('A')
    expect(gradeOf(4.9, 100).letter).toBe('A')
    expect(gradeOf(5, 100).letter).toBe('B')
    expect(gradeOf(14.9, 100).letter).toBe('B')
    expect(gradeOf(15, 100).letter).toBe('C')
    expect(gradeOf(24.9, 100).letter).toBe('C')
    expect(gradeOf(25, 100).letter).toBe('D')
    expect(gradeOf(34.9, 100).letter).toBe('D')
    expect(gradeOf(35, 100).letter).toBe('F')
  })

  it('coverage lowers a letter in proportion to what is left unimplemented', () => {
    // A third of the unimplemented share joins divergence before banding, so
    // the cost rises smoothly rather than at three thresholds.
    expect(gradeOf(0, 78.7)).toEqual({
      letter: 'B',
      qualifier: 'no divergence',
      band: 'partial',
      capped: true,
      capAt: 'B',
    })
    expect(gradeOf(1, 65)).toMatchObject({ letter: 'B', capped: true, capAt: 'B' })
    expect(gradeOf(1, 45)).toMatchObject({ letter: 'C', capped: true, capAt: 'C' })
    expect(gradeOf(0, 1)).toMatchObject({ letter: 'D', capped: true, capAt: 'D' })
  })

  it('coverage never raises a letter', () => {
    // effective is never below divergence, so a target can only be moved down
    // the scale by what it declines.
    for (const divergence of [0, 1.8, 12.3, 20.9, 30, 40]) {
      for (const coverage of [100, 99.2, 91.3, 80, 65, 45, 1]) {
        const full = gradeOf(divergence, 100)
        const partial = gradeOf(divergence, coverage)
        const order = ['A+', 'A', 'B', 'C', 'D', 'F']
        expect(
          order.indexOf(partial.letter),
          `${divergence}% divergence at ${coverage}% coverage`,
        ).toBeGreaterThanOrEqual(order.indexOf(full.letter))
      }
    }
  })

  it('capAt is the ceiling coverage imposed, and null when coverage did nothing', () => {
    // Dynalite: divergence alone gives B, coverage takes it to C.
    expect(gradeOf(12.3, 80)).toMatchObject({ letter: 'C', capped: true, capAt: 'C' })
    // LocalStack: graded on its divergence, coverage costs it nothing.
    expect(gradeOf(15.6, 99.2)).toMatchObject({ letter: 'C', capped: false, capAt: null })
    // Full coverage can never report a ceiling.
    expect(gradeOf(12.3, 100)).toMatchObject({ letter: 'B', capped: false, capAt: null })
    expect(gradeOf(40, 100)).toMatchObject({ letter: 'F', capped: false, capAt: null })
  })

  it('qualifiers name the divergence band in plain language', () => {
    // The qualifier reads divergence, not the effective figure: it describes
    // how much the target gets wrong, which coverage does not change.
    expect(gradeOf(1.8, 100).qualifier).toBe('low divergence')
    expect(gradeOf(12.3, 100).qualifier).toBe('moderate divergence')
    expect(gradeOf(16.1, 100).qualifier).toBe('high divergence')
    expect(gradeOf(28, 100).qualifier).toBe('very high divergence')
    expect(gradeOf(40, 100).qualifier).toBe('severe divergence')
    expect(gradeOf(12.3, 80).qualifier).toBe('moderate divergence')
  })

  it('the baseline carries no letter, on every surface that reads one', () => {
    // Real DynamoDB is what a grade measures distance from, so it is not graded
    // against itself. The constant is shared rather than restated per surface:
    // the results table, the badges, the endpoints and the agent corpus each
    // used to derive their own, and the table was still publishing A+ after the
    // site had stopped.
    expect(BASELINE_LABEL).toBe('baseline')
    expect(BASELINE_GRADE).toEqual({
      letter: null,
      qualifier: 'baseline',
      band: 'none',
      capped: false,
      capAt: null,
    })
    // It reuses the null-letter shape a consumer already handles for a target
    // that scored nothing, distinguished by the qualifier rather than by a
    // letter they would have to special-case.
    expect(BASELINE_GRADE.letter).toBe(gradeOf(null, null).letter)
    expect(BASELINE_GRADE.qualifier).not.toBe(gradeOf(null, null).qualifier)
  })

  it('nothing scored grades nothing', () => {
    expect(gradeOf(null, null)).toEqual({
      letter: null,
      qualifier: 'not scored',
      band: 'none',
      capped: false,
      capAt: null,
    })
    expect(gradeOf(null, 100).letter).toBe(null)
    expect(gradeOf(0, null).letter).toBe(null)
  })

  it('letters agree with the printed one-decimal figures at every boundary sliver', () => {
    // 4.96% prints "5.0%", so the letter must be the B a printed 5.0 demands,
    // not the A that raw-value banding would give.
    expect(gradeOf(4.96, 100).letter).toBe('B')
    expect(gradeOf(4.94, 100).letter).toBe('A')
    expect(gradeOf(1, 89.98)).toMatchObject({ letter: 'A', capped: false })
    // A divergence that merely rounds to 0.0% is still not zero: the letter
    // is A, never A+ - the top grade reads the raw count alone.
    expect(gradeOf(0.04, 100).letter).toBe('A')
    expect(gradeOf(0.04, 100).qualifier).toBe('low divergence')
  })

  it('a malformed input grades nothing, never F', () => {
    // NaN falls through every band bound (NaN comparisons are all false), so
    // without the finite guard a data fault would publish the worst letter.
    expect(gradeOf(NaN, 100).letter).toBe(null)
    expect(gradeOf(0, NaN).letter).toBe(null)
    expect(gradeOf(Infinity, 100).letter).toBe(null)
  })

  it('band colours restate the published colour boundaries', () => {
    expect(gradeOf(0, 100).band).toBe('pass')
    expect(gradeOf(4.9, 100).band).toBe('pass')
    expect(gradeOf(5, 100).band).toBe('partial')
    expect(gradeOf(24.9, 100).band).toBe('partial')
    expect(gradeOf(25, 100).band).toBe('fail')
  })

  it('pins the criteria the published grades were computed under', () => {
    // A threshold change moves grades on targets that changed nothing, so the
    // criteria are versioned: retuning bands or caps must bump the version and
    // date the change in the methodology.
    //
    // The criteria are keyed BY version rather than asserted as bare literals.
    // A bare literal is updated in place by whoever changed the threshold - the
    // test goes green and the version never moves, which is the exact failure
    // the versioning exists to prevent, and it would be silent. Keyed this way,
    // changing a band with no matching entry fails with the instruction rather
    // than passing after a one-line edit. Old versions stay listed: they are the
    // record of what published grades were computed under, and the methodology's
    // dated criteria section is the prose half of the same record.
    const CRITERIA_BY_VERSION = {
      1: {
        bands: [
          { letter: 'A', under: 5 },
          { letter: 'B', under: 15 },
          { letter: 'C', under: 25 },
          { letter: 'D', under: 35 },
        ],
        divisor: 3,
        aPlus: { divergence: 0, coverage: 100 },
        // Any unanswered test left a run with no figures at all.
        unanswered: { emulator: 'not scored', aws: 'not scored', everyTest: 'not scored' },
      },
      2: {
        bands: [
          { letter: 'A', under: 5 },
          { letter: 'B', under: 15 },
          { letter: 'C', under: 25 },
          { letter: 'D', under: 35 },
        ],
        divisor: 3,
        aPlus: { divergence: 0, coverage: 100 },
        // On an emulator an unanswered test counts as a fail. Real AWS keeps
        // the version 1 rule, and a run where nothing was answered is not
        // scored under either.
        unanswered: { emulator: 'fail', aws: 'not scored', everyTest: 'not scored' },
      },
    }

    const criteria = CRITERIA_BY_VERSION[GRADING_VERSION]
    expect(
      criteria,
      `GRADING_VERSION is ${GRADING_VERSION} with no criteria recorded for it. Add the new bands and divisor to CRITERIA_BY_VERSION and date the change in the methodology's grading criteria section.`,
    ).toBeDefined()

    expect(
      GRADE_BANDS,
      `the divergence bands changed without bumping GRADING_VERSION (still ${GRADING_VERSION}). A retune regrades targets whose results never moved, so bump the version and date it in the methodology.`,
    ).toEqual(criteria.bands)

    expect(
      COVERAGE_DIVISOR,
      `the coverage divisor changed without bumping GRADING_VERSION (still ${GRADING_VERSION}). Bump the version and date it in the methodology.`,
    ).toBe(criteria.divisor)

    // The A+ gate is a rule rather than a table, so it is asserted
    // behaviourally: zero on both axes earns it, and anything that merely
    // rounds to the boundary does not.
    expect(A_PLUS.divergence).toBe(criteria.aPlus.divergence)
    expect(A_PLUS.coverage).toBe(criteria.aPlus.coverage)
    expect(gradeOf(0, 100).letter).toBe('A+')
    expect(gradeOf(0.04, 100).letter).toBe('A')
    expect(gradeOf(0, 99.99).letter).toBe('A')

    // The unanswered-test rule is asserted the same way, by what axesOf does
    // with one unanswered test in ten, and with every test unanswered.
    const readingOf = (counts, rule) => {
      const axes = axesOf(counts, { rule })
      if (axes.divergence === null && axes.coverage === null) return 'not scored'
      const asFail = axesOf({ ...counts, failed: counts.failed + counts.indeterminate, indeterminate: 0 }, { rule })
      return axes.divergence === asFail.divergence && axes.coverage === asFail.coverage ? 'fail' : 'something else'
    }
    const some = { passed: 8, failed: 1, count: 10, indeterminate: 1 }
    const every = { passed: 0, failed: 0, count: 10, indeterminate: 10 }
    expect(readingOf(some, EMULATOR_RULE), 'an unanswered test on an emulator').toBe(criteria.unanswered.emulator)
    expect(readingOf(some, AWS_RULE), 'an unanswered test on real AWS').toBe(criteria.unanswered.aws)
    for (const rule of [EMULATOR_RULE, AWS_RULE]) {
      expect(readingOf(every, rule), `every test unanswered under ${rule}`).toBe(criteria.unanswered.everyTest)
    }
  })

  it('the current criteria version is 2, dated on or after the day letters began', () => {
    expect(GRADING_VERSION).toBe(2)
    // The day letters began stays where it was: it decides which stored runs
    // carry a letter at all, and moving it would strip letters from history.
    expect(GRADING_CRITERIA_EFFECTIVE).toBe('2026-08-12')
    expect(GRADING_VERSION_EFFECTIVE).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(GRADING_VERSION_EFFECTIVE > GRADING_CRITERIA_EFFECTIVE).toBe(true)
  })

  it('the stored board sits on the right side of the date the current version took effect', () => {
    // A movement across GRADING_VERSION_EFFECTIVE is flagged as a change of method.
    // A board measured by a suite before FIRST_V2_SUITE used the earlier method
    // (no re-run of unanswered tests, no probe changes, no setup-failed mark),
    // so its runs must predate the date. A board measured by FIRST_V2_SUITE or
    // later used the new method, so its runs must not. Set the date to the day
    // the release that first carries version 2 is cut.
    const { suite } = JSON.parse(readFileSync(join('results', 'summary.json'), 'utf8'))
    const major = Number.parseInt(suite?.version, 10)
    expect(Number.isInteger(major), `no suite version in results/summary.json: ${suite?.version}`).toBe(true)
    const newest = newestRunDateIn('results')
    expect(newest, 'no stored run was found to compare against').toMatch(/^\d{4}-\d{2}-\d{2}$/)
    if (major < FIRST_V2_SUITE_MAJOR) {
      expect(GRADING_VERSION_EFFECTIVE > newest, `GRADING_VERSION_EFFECTIVE ${GRADING_VERSION_EFFECTIVE} is not after the newest run measured by suite ${suite.version}, ${newest}`).toBe(true)
    } else {
      expect(GRADING_VERSION_EFFECTIVE <= newest, `GRADING_VERSION_EFFECTIVE ${GRADING_VERSION_EFFECTIVE} is after the newest run measured by suite ${suite.version}, ${newest}`).toBe(true)
    }
  })

  it('reads the newest run date from a results directory', () => {
    const dir = mkdtempSync(join(tmpdir(), 'run-dates-'))
    try {
      writeFileSync(join(dir, 'a.json'), JSON.stringify({ startTime: Date.parse('2026-11-29T12:00:00Z'), testResults: [] }))
      // Late on the day the version took effect, so the guard's comparison fails.
      writeFileSync(join(dir, 'b.json'), JSON.stringify({ startTime: Date.parse(`${GRADING_VERSION_EFFECTIVE}T23:30:00Z`), testResults: [] }))
      writeFileSync(join(dir, 'summary.json'), JSON.stringify({ schemaVersion: 1 }))
      expect(newestRunDateIn(dir)).toBe(GRADING_VERSION_EFFECTIVE)
      expect(GRADING_VERSION_EFFECTIVE > newestRunDateIn(dir)).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('the board matches the criteria, row by row', () => {
    // The published board, each row as of its own run. A letter here moving
    // without a figure moving means the criteria moved.
    const board = [
      ['dynoxide', 0.0, 98.6, 'A', true],
      ['dynoxide-wasm', 0.0, 86.7, 'A', true],
      ['extenddb', 2.0, 91.3, 'A', false],
      ['ministack', 11.2, 100.0, 'B', false],
      ['dynalite', 12.3, 80.0, 'C', true],
      ['localstack', 15.6, 99.2, 'C', false],
      ['dynamodb-local', 15.9, 97.9, 'C', false],
      ['floci', 20.8, 99.1, 'C', false],
    ]
    for (const [slug, divergence, coverage, letter, capped] of board) {
      const g = gradeOf(divergence, coverage)
      expect(g.letter, `${slug} letter`).toBe(letter)
      expect(g.capped, `${slug} capped`).toBe(capped)
      expect(g.capAt, `${slug} capAt`).toBe(capped ? letter : null)
    }
  })

  it('an unanswered test buys nothing, because on an emulator it counts as a fail', () => {
    // A target controls its own responses, and a 503 classifies as
    // unanswered (src/indeterminate.ts). Turning a fail into an unanswered
    // test must never improve either figure, or a target could buy a letter
    // by answering 503 where it would have answered wrongly.
    const SUITE = 998
    const clean = axesOf({ passed: 834, failed: 156, count: SUITE })
    expect(gradeOf(clean.divergence, clean.coverage).letter).toBe('C')

    for (const k of [1, 7, 14, 60]) {
      const bought = axesOf({ passed: 834, failed: 156 - k, count: SUITE, indeterminate: k })
      expect(bought.divergence, `${k} converted`).toBeGreaterThanOrEqual(clean.divergence)
      expect(bought.coverage, `${k} converted`).toBeLessThanOrEqual(clean.coverage)
      expect(gradeOf(bought.divergence, bought.coverage).letter, `${k} converted`).toBe('C')
    }
  })

  it('real AWS keeps the old rule: any unanswered test leaves the counts unscored', () => {
    const SUITE = 998
    for (const k of [1, 7, 14, 60]) {
      const counts = { passed: 834, failed: 156 - k, count: SUITE, indeterminate: k }
      expect(axesOf(counts, { rule: AWS_RULE }), `${k} unanswered`).toEqual({ divergence: null, coverage: null })
    }
  })

  it('grades a 1,908-test run with three unanswered tests D', () => {
    const counts = { passed: 1248, failed: 578, count: 1908, indeterminate: 3 }
    expect(counts.passed + counts.failed + 79 + counts.indeterminate).toBe(counts.count)
    const { divergence, coverage } = axesOf(counts)
    expect(divergence).toBeCloseTo((581 / 1908) * 100, 10)
    expect(divergence.toFixed(2)).toBe('30.45')
    expect(coverage).toBeCloseTo((1829 / 1908) * 100, 10)
    expect(coverage.toFixed(2)).toBe('95.86')
    // The bands read the one-decimal figures the board prints: 30.5 and 95.9.
    expect(effectiveOf(Number(divergence.toFixed(1)), Number(coverage.toFixed(1)))).toBe(31.9)
    expect(gradeOf(divergence, coverage).letter).toBe('D')

    // The same counts under the real-AWS rule are not scored.
    expect(axesOf(counts, { rule: AWS_RULE })).toEqual({ divergence: null, coverage: null })
  })

  it('a run with nothing answered, or nothing in it, is not scored under either rule', () => {
    for (const rule of [EMULATOR_RULE, AWS_RULE]) {
      expect(axesOf({ passed: 0, failed: 0, count: 12, indeterminate: 12 }, { rule }), rule).toEqual({
        divergence: null,
        coverage: null,
      })
      expect(axesOf({ passed: 0, failed: 0, count: 0, indeterminate: 0 }, { rule }), rule).toEqual({
        divergence: null,
        coverage: null,
      })
    }
  })

  it('a run with no unanswered tests reads the same under both rules', () => {
    for (const counts of [
      { passed: 834, failed: 156, count: 998 },
      { passed: 834, failed: 156, count: 998, indeterminate: 0 },
      { passed: 0, failed: 0, count: 20, indeterminate: 0 },
      { passed: 990, failed: 0, count: 998 },
    ]) {
      expect(axesOf(counts, { rule: AWS_RULE })).toEqual(axesOf(counts, { rule: EMULATOR_RULE }))
      expect(axesOf(counts)).toEqual(axesOf(counts, { rule: EMULATOR_RULE }))
    }
  })

  it('refuses a rule it does not know, rather than falling back to either', () => {
    expect(() => axesOf({ passed: 1, failed: 0, count: 1 }, { rule: 'AWS' })).toThrow(/rule/)
    expect(() => axesOf({ passed: 1, failed: 0, count: 1 }, { rule: null })).toThrow(/rule/)
  })

  it('prices a scope withdrawal, and the price is a measurement not a law', () => {
    // Withdrawing a failing test drops divergence and coverage by the same
    // amount, so the effective figure falls by (1 - 1/divisor) of it. The
    // target still gains; it pays more than it used to.
    //
    // The figure below is what today's board costs, not a property of the
    // criteria: a target far enough into F can still reach B by withdrawing
    // everything it fails. When a new target moves this number, re-derive it
    // and disclose the new one - never raise it to make the test pass.
    const SUITE = 998
    const CHEAPEST_BUY_TODAY = 14
    const ORDER = ['A+', 'A', 'B', 'C', 'D', 'F']
    const board = [
      ['dynoxide', 0, 14], ['dynoxide-wasm', 0, 133], ['extenddb', 20, 87],
      ['dynalite', 123, 200], ['localstack', 156, 8], ['dynamodb-local', 159, 21],
      ['ministack', 112, 0], ['floci', 208, 9],
    ]
    const gradeCounts = (failed, skipped) =>
      gradeOf((failed / SUITE) * 100, ((SUITE - skipped) / SUITE) * 100).letter

    let cheapest = Infinity
    for (const [, failed, skipped] of board) {
      const now = gradeCounts(failed, skipped)
      for (let k = 1; k <= failed; k++) {
        if (ORDER.indexOf(gradeCounts(failed - k, skipped + k)) < ORDER.indexOf(now)) {
          cheapest = Math.min(cheapest, k)
          break
        }
      }
    }
    expect(
      cheapest,
      'the cheapest letter a target can buy by declaring failing tests unsupported has moved. Re-derive the published figure rather than editing this one.',
    ).toBe(CHEAPEST_BUY_TODAY)

    // The worked example the methodology publishes.
    expect(gradeCounts(156 - 7, 8 + 7)).toBe('C')
    expect(gradeCounts(156 - 14, 8 + 14)).toBe('B')
  })
})

describe('compareGrades', () => {
  const row = (name, divergenceValue, coverageValue) => ({ name, divergenceValue, coverageValue })
  const order = (rows) => [...rows].sort(compareGrades).map((r) => r.name)

  it('seats a better letter first, even over a row diverging less', () => {
    // 1.8% over 78.9% coverage reads 8.8 effective, a B; 2.4% over 95.7% reads
    // 3.8, an A. Sorting on divergence alone put the B above the A.
    const capped = row('capped', 1.8, 78.9)
    const broad = row('broad', 2.4, 95.7)
    expect(gradeOf(capped.divergenceValue, capped.coverageValue).letter).toBe('B')
    expect(gradeOf(broad.divergenceValue, broad.coverageValue).letter).toBe('A')
    expect(order([capped, broad])).toEqual(['broad', 'capped'])
  })

  it('orders within a letter by the effective figure the letter was read from', () => {
    // Both B: 6.6% over 95.9% reads 8.0 effective, 1.8% over 78.9% reads 8.8.
    expect(order([row('capped', 1.8, 78.9), row('broad', 6.6, 95.9)])).toEqual(['broad', 'capped'])
  })

  it('puts A+ above an A that rounds to the same figures', () => {
    // One fail in a large suite prints 0.0% without being zero.
    expect(order([row('one-fail', 0.04, 100), row('perfect', 0, 100)])).toEqual(['perfect', 'one-fail'])
  })

  it('breaks a tie the rounding leaves on raw divergence, then coverage', () => {
    expect(order([row('more', 1.04, 100), row('less', 1.01, 100)])).toEqual(['less', 'more'])
    expect(order([row('narrower', 1, 99.96), row('wider', 1, 99.99)])).toEqual(['wider', 'narrower'])
  })

  it('seats an unscored row after every letter, and leaves rows it cannot separate tied', () => {
    expect(order([row('empty', null, null), row('worst', 90, 10)])).toEqual(['worst', 'empty'])
    expect(compareGrades(row('a', 3, 97), row('b', 3, 97))).toBe(0)
    expect(compareGrades(row('a', null, null), row('b', null, null))).toBe(0)
  })
})

describe('regionalGapOf', () => {
  // Figures as fractions of a 1,266-test suite, the size the board measured
  // on 11 October 2026, so the boundary cases are the ones the board met.
  const of = (failed) => (failed / 1266) * 100
  const at = (entries) => Object.entries(entries).map(([region, divergence]) => ({ region, divergence }))

  it('is null when every region gives the published letter', () => {
    expect(regionalGapOf(of(1), 99.4, at({ 'af-south-1': of(1), 'me-central-1': of(16) }))).toBeNull()
  })

  it('names the regions a letter does not survive, a band boundary at a time', () => {
    // 31 fails at 95.7% coverage is an effective 3.8, an A. 46 in me-central-1
    // is 5.0, which the A band does not include.
    const gap = regionalGapOf(of(31), 95.7, at({ 'af-south-1': of(31), 'eu-south-2': of(45), 'me-central-1': of(46) }))
    expect(gap).toEqual([{ letter: 'B', regions: ['eu-south-2', 'me-central-1'] }])
  })

  it('compares the letter, not the band, so a capped row is held to its own letter', () => {
    // Zero divergence at 88% coverage is an effective 4.0. Thirteen split fails
    // put a region at 5.0, and the A the row publishes does not hold there.
    const gap = regionalGapOf(0, 88, at({ 'af-south-1': 0, 'eu-west-2': of(5), 'eu-south-2': of(13) }))
    expect(gap).toEqual([{ letter: 'B', regions: ['eu-south-2'] }])
  })

  it('takes A+ to A on any regional failure at all', () => {
    expect(regionalGapOf(0, 100, at({ 'eu-west-2': 0, 'us-east-1': of(1) }))).toEqual([
      { letter: 'A', regions: ['us-east-1'] },
    ])
  })

  it('lists several lower letters nearest first, each with its regions sorted', () => {
    const gap = regionalGapOf(4, 100, at({ x: 4, 'zz-2': 30, 'zz-1': 6, 'aa-1': 6 }))
    expect(gap).toEqual([
      { letter: 'B', regions: ['aa-1', 'zz-1'] },
      { letter: 'D', regions: ['zz-2'] },
    ])
  })

  it('skips a region with no figure rather than grading it F', () => {
    expect(regionalGapOf(0, 100, at({ 'eu-west-2': 0, 'us-east-1': null }))).toBeNull()
  })

  it('has nothing to say about a row with no letter', () => {
    expect(regionalGapOf(null, null, at({ 'eu-west-2': 10 }))).toBeNull()
  })
})

describe('regionalLetterOf and regionalClauseOf', () => {
  const gap = (...regions) => [{ letter: 'B', regions }]

  it('names up to three regions and counts beyond that', () => {
    expect(regionalLetterOf(gap('me-central-1'))).toBe('B against me-central-1')
    expect(regionalLetterOf(gap('eu-south-2', 'me-central-1'))).toBe('B against eu-south-2 and me-central-1')
    expect(regionalLetterOf(gap('a-1', 'b-1', 'c-1'))).toBe('B against a-1, b-1 and c-1')
    expect(regionalLetterOf(gap('a-1', 'b-1', 'c-1', 'd-1'))).toBe('B against 4 regions')
  })

  it('separates several letters so a region list cannot run into the next letter', () => {
    expect(regionalLetterOf([{ letter: 'B', regions: ['a-1'] }, { letter: 'C', regions: ['b-1'] }])).toBe(
      'B against a-1; C against b-1',
    )
  })

  it('puts the cause on the regions, and says nothing when the letter holds', () => {
    expect(regionalClauseOf(gap('eu-south-2', 'me-central-1'))).toBe(
      `B against eu-south-2 and me-central-1, ${REGIONAL_CAUSE}`,
    )
    expect(REGIONAL_CAUSE).toMatch(/real DynamoDB/)
    expect(regionalLetterOf(null)).toBe('')
    expect(regionalClauseOf(null)).toBe('')
  })
})

describe('grading a raw results document end to end', () => {
  // A Vitest JSON document in the shape a run writes: ten tests, six passed,
  // one failed with an answer, one skipped by its probe, and two that got no
  // answer, each carrying the marker src/setup.ts stamps on the test's meta.
  // The counts are chosen so that each wrong treatment of an unanswered test
  // lands on a different letter: as a fail it is D, as a skip it is C, left
  // out of the totals it is C, and under the old rule there is no letter.
  const raw = () =>
    JSON.parse(readFileSync(new URL('../fixtures/grading/test-level-no-answer.json', import.meta.url), 'utf8'))

  it('counts the unanswered tests as fails and lands on D', () => {
    const verdicts = classifyResults(raw())
    const unanswered = verdicts.filter((v) => v.verdict === 'indeterminate')
    expect(unanswered.map((v) => v.reason.at)).toEqual(['test', 'test'])

    const scored = scoreVerdicts(verdicts)
    expect(scored).toMatchObject({ passed: 6, failed: 1, skipped: 1, indeterminate: 2, count: 10 })
    expect(isRunUnanswered(scored)).toBe(false)

    const { divergence, coverage } = axesOf(scored)
    expect(divergence).toBeCloseTo(30, 10)
    expect(coverage).toBeCloseTo(90, 10)
    expect(gradeOf(divergence, coverage).letter).toBe('D')

    // The same document under the real-AWS rule has no letter.
    const aws = axesOf(scored, { rule: AWS_RULE })
    expect(gradeOf(aws.divergence, aws.coverage).letter).toBeNull()
  })

  it('is not scored when the run wrote a run-level sidecar', () => {
    const sidecar = { runLevel: [{ reason: 'table-active-timeout', phase: 'provisioning' }] }
    const verdicts = classifyResults(raw(), sidecar)
    expect(new Set(verdicts.map((v) => v.reason?.at))).toEqual(new Set(['run']))

    const scored = scoreVerdicts(verdicts)
    expect(scored).toMatchObject({ passed: 0, failed: 0, skipped: 0, indeterminate: 10, count: 10 })
    expect(isRunUnanswered(scored)).toBe(true)
    const { divergence, coverage } = axesOf(scored)
    expect({ divergence, coverage }).toEqual({ divergence: null, coverage: null })
    expect(gradeOf(divergence, coverage).letter).toBeNull()
  })
})

// The major version of the first suite release that measures under grading
// criteria version 2.
const FIRST_V2_SUITE_MAJOR = 4

// The UTC date of the newest run among a directory's Vitest results files,
// read as the site dates a run (runDateOf in site/lib/scoring.mjs). Files
// without a numeric startTime (the summary, the tag manifest) are not runs.
function newestRunDateIn(dir) {
  let newest = null
  for (const name of readdirSync(dir).filter((n) => n.endsWith('.json'))) {
    const doc = JSON.parse(readFileSync(join(dir, name), 'utf8'))
    if (typeof doc?.startTime !== 'number' || !Array.isArray(doc.testResults)) continue
    const date = new Date(doc.startTime).toISOString().slice(0, 10)
    if (newest === null || date > newest) newest = date
  }
  return newest
}
