// The letter grade published beside the two axes, shared by the results table,
// the badges and the site so the three can never disagree.
//
// The grade is a reading aid, not a third metric. Divergence sets the letter
// and coverage can only lower it, never raise it. Both figures stay published
// beside every grade, and the grade is recomputable from them with the criteria
// below.
//
// The 5% and 25% boundaries carry over the numbers the board has published as
// its colour bands since it began. The numbers carry over; the denominator does
// not. Those bands sat on correctness - 95% and 75%, over the operations a
// target implements - and these sit on divergence, over the whole suite, so the
// same digits cut a different line at anything below full coverage: at 80%
// coverage, 5% divergence is 93.75% correctness, which the old amber band
// caught. The coverage weight below answers that leniency. The splits at 15%
// and 35% are new lines, and so is the weight.
//
// The cap rolls rather than stepping. Withdrawing a failing test lowers
// divergence and coverage by the same amount, so a stepped cap left gaps
// between its steps where a target could decline what it failed, cross a band,
// and never reach the step that would have held it.
//
// A weight prices every withdrawal, but it does not stop one: withdrawal moves
// the effective figure by (1 - weight) of what was withdrawn, so only a weight
// of 1 removes the gain, and that is a skip counted as heavily as a fail. The
// prose says the price rose rather than claiming the gap closed.
//
// Criteria changes are versioned. A retuned threshold moves published grades
// on targets that changed nothing - the documented failure mode of every
// graded system - so any change here bumps GRADING_VERSION and is dated in
// the methodology's grading criteria section.

export const GRADING_VERSION = 2

// The day letters were first published, and the only place it is written down.
//
// It is a predicate: the feed and the history read it to decide which runs
// predate graded criteria and so carry no letter. Later versions regrade every
// run from this day on, so it does not move when the version does. The
// CHANGELOG heading keeps its own date - that is the release, a different
// fact that happens to coincide.
export const GRADING_CRITERIA_EFFECTIVE = '2026-08-12'

// The day the current version (GRADING_VERSION) took effect, for the
// methodology's caption beside the version number. Version 2 counts an
// unanswered test on an emulator as a fail (see axesOf in score.mjs). Set when
// the version is released; tests read it from here rather than restating it.
export const GRADING_VERSION_EFFECTIVE = '2026-12-03'

const longDate = (iso) =>
  new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  })

/** The day letters began, in the long form the pages print. */
export const gradingCriteriaEffectiveLabel = () => longDate(GRADING_CRITERIA_EFFECTIVE)

/** The day the current version took effect, in the long form the pages print. */
export const gradingVersionEffectiveLabel = () => longDate(GRADING_VERSION_EFFECTIVE)

// Divergence bands, upper bound exclusive, in points of the whole suite.
// The letter for a divergence below `under`, best first. F catches the rest.
export const GRADE_BANDS = [
  { letter: 'A', under: 5 },
  { letter: 'B', under: 15 },
  { letter: 'C', under: 25 },
  { letter: 'D', under: 35 },
]

// A+ is zero divergence over the whole suite: nothing failed and nothing
// declined. Both halves read raw values, because a single fail in a large enough
// suite displays as 0.0% without being zero, and a target one test short of the
// suite does not print 100.0% coverage.
export const A_PLUS = Object.freeze({ divergence: 0, coverage: 100, exact: true })

// What a declined test costs against the letter, relative to a failed one:
//
//   effective = divergence + (100 - coverage) / COVERAGE_DIVISOR
//
// so a target implementing everything is graded on divergence alone. Since
// effective is never below divergence, coverage can only lower a letter.
//
// A divisor rather than a decimal weight, because this is published for
// consumers to regrade with: 0.333... is not representable, and a rounded
// decimal lands on the other side of a band boundary from the division.
//
// Three is a judgement. At 1 a skip is a fail; much higher and it does nothing.
// A third puts a target declining 30% of the suite two bands behind one that
// implements it all, and leaves a target declining 2% where divergence puts it.
export const COVERAGE_DIVISOR = 3

// Plain-language reading of the divergence behind a grade, shown where the
// bare percentage used to stand alone: "0.0% diverges" reads as a zero, and
// "no divergence" reads as what it is.
const QUALIFIERS = [
  { under: 5, text: 'low divergence' },
  { under: 15, text: 'moderate divergence' },
  { under: 25, text: 'high divergence' },
  { under: 35, text: 'very high divergence' },
]

// Grade order, best first. The standings sort on it (see compareGrades).
const ORDER = ['A+', 'A', 'B', 'C', 'D', 'F']

// The colour band a letter falls in, matching the board's published colour
// boundaries: the A range is the green band, B and C span the amber one, D
// and F the red. A capped letter wears its capped colour - the cap is the
// grade, not a footnote to a better one.
const BAND_OF = { 'A+': 'pass', A: 'pass', B: 'partial', C: 'partial', D: 'fail', F: 'fail' }

// The colour band for a letter on its own, for surfaces that show the criteria
// rather than a graded row - the board's legend, which needs a tinted chip per
// letter without a target to grade. Exported so the legend derives its colours
// from the same table the rows do.
export const bandOf = (letter) => BAND_OF[letter] ?? 'none'

const letterFor = (divergence) =>
  GRADE_BANDS.find((b) => divergence < b.under)?.letter ?? 'F'

// The figure the bands read: divergence plus the weighted share the target
// declines, rounded to the one decimal the board publishes so a reader working
// it out from the two figures on a card lands on the same letter.
export const effectiveOf = (divergence, coverage) =>
  Number((divergence + (100 - coverage) / COVERAGE_DIVISOR).toFixed(1))

/**
 * Grade a target from its two published figures. Null in, null out: a target
 * that implemented nothing has no divergence to grade, and inventing a letter
 * for it would rank an empty target - the same reason its divergence is null.
 */
export function gradeOf(divergenceValue, coverageValue) {
  // Null in, null out - and NaN counts as null. Without the finite check a
  // malformed input would fall through every band bound (NaN comparisons are
  // all false) and grade F: the worst published letter, manufactured from a
  // data fault rather than a measurement.
  if (!Number.isFinite(divergenceValue) || !Number.isFinite(coverageValue)) {
    return { letter: null, qualifier: NOT_SCORED_LABEL, band: 'none', capped: false, capAt: null }
  }

  // The bands read the figures at the one decimal place the board publishes,
  // via the same toFixed the display uses, so a letter can never disagree with
  // the numbers printed beside it. Grading the raw values instead opens a sliver
  // at every boundary where the printed figures satisfy a band the letter denies.
  const divergence = Number(divergenceValue.toFixed(1))
  const coverage = Number(coverageValue.toFixed(1))

  // A+ alone reads the raw values, on both axes: zero failing tests and nothing
  // declined. A divergence that merely rounds to 0.0% is not zero, and a target
  // one test short of the suite does not print 100.0% coverage.
  const perfect =
    divergenceValue === A_PLUS.divergence && coverageValue === A_PLUS.coverage

  // Divergence alone gives the letter the target would hold if it implemented
  // everything; the effective figure gives the one it actually holds. The second
  // is never better than the first, because effective >= divergence always.
  const base = divergenceValue === A_PLUS.divergence ? 'A+' : letterFor(divergence)
  const letter = perfect ? 'A+' : letterFor(effectiveOf(divergence, coverage))

  const qualifier =
    divergenceValue === A_PLUS.divergence
      ? 'no divergence'
      : (QUALIFIERS.find((q) => divergence < q.under)?.text ?? 'severe divergence')

  // Published only where coverage actually lowered the letter. A row graded on
  // its divergence alone reports no ceiling, so a consumer ranking on letters
  // can tell the two apart.
  const capped = letter !== base

  return { letter, qualifier, band: BAND_OF[letter], capped, capAt: capped ? letter : null }
}

// A row with no letter (nothing scored) ranks after F.
const rankOf = (letter) => (letter === null ? ORDER.length : ORDER.indexOf(letter))

// The effective figure a row's letter was read from, at the published decimal
// as gradeOf reads it. Unscored rows carry none.
const effectiveKeyOf = (row) =>
  Number.isFinite(row.divergenceValue) && Number.isFinite(row.coverageValue)
    ? effectiveOf(Number(row.divergenceValue.toFixed(1)), Number(row.coverageValue.toFixed(1)))
    : Number.POSITIVE_INFINITY

// Missing figures sort last whichever way the column runs.
const asc = (v) => (Number.isFinite(v) ? v : Number.POSITIVE_INFINITY)
const desc = (v) => (Number.isFinite(v) ? v : Number.NEGATIVE_INFINITY)
const compare = (x, y) => (x < y ? -1 : x > y ? 1 : 0)

/**
 * The order the results table and the board seat targets in: by letter, best
 * first, then by the effective figure within a letter, then by raw divergence
 * and coverage for anything the rounding leaves tied. Returns 0 for rows the
 * figures cannot separate, and callers break that on name.
 *
 * The letter leads so the order never contradicts the letters printed down it.
 * Sorting on divergence alone seated a target that covers less of the suite,
 * and so holds a lower letter, above a better-graded one diverging slightly
 * more. Within a letter the effective figure decides because it is the number
 * the letter was read from, so a row near the top of its band sits above one
 * near the bottom.
 */
export function compareGrades(a, b) {
  return (
    rankOf(gradeOf(a.divergenceValue, a.coverageValue).letter) -
      rankOf(gradeOf(b.divergenceValue, b.coverageValue).letter) ||
    compare(effectiveKeyOf(a), effectiveKeyOf(b)) ||
    compare(asc(a.divergenceValue), asc(b.divergenceValue)) ||
    compare(desc(b.coverageValue), desc(a.coverageValue))
  )
}

// ── Where a letter does not hold ─────────────────────────────────────────────
//
// A row's letter is read from the target's best-matching regions. Real DynamoDB
// does not answer every test the same way in every region, so scored against a
// region that answers some of them differently, a target can earn a lower
// letter than the one it publishes - near a band boundary, a handful of split
// tests is enough.
//
// The criteria do not change for it (#271). Grading from the worst region would
// make letters follow AWS's rollout schedule, dropping a target that changed
// nothing when one region diverged and lifting it when the region converged
// again. So the letter stays and the row says where it does not hold, with the
// difference put on the regions' answers rather than on the target. A note can
// come and go between runs with no change in the target at all.

/**
 * The lower letters a target would earn in the regions its letter was not read
 * from, nearest first: `[{ letter, regions }]`, or null when every observed
 * region gives the published letter. `regions` is `[{ region, divergence }]`.
 * Coverage is the row's own: withdrawal is region-invariant, so only divergence
 * moves between regions.
 */
export function regionalGapOf(divergence, coverage, regions) {
  const published = gradeOf(divergence, coverage).letter
  if (published === null) return null
  const lower = new Map()
  for (const { region, divergence: d } of regions ?? []) {
    // A region with no figure (an indeterminate run) has no letter to compare.
    const { letter } = gradeOf(d, coverage)
    if (letter === null || rankOf(letter) <= rankOf(published)) continue
    if (!lower.has(letter)) lower.set(letter, [])
    lower.get(letter).push(region)
  }
  if (lower.size === 0) return null
  return [...lower]
    .sort(([a], [b]) => rankOf(a) - rankOf(b))
    .map(([letter, rs]) => ({ letter, regions: rs.sort() }))
}

// The cause, worded so it sits with the regions. "B in me-central-1" read as
// the target doing worse there, when the target gives the answer most regions
// give and it is me-central-1 that answers differently.
export const REGIONAL_CAUSE = 'where real DynamoDB answers some tests differently'

// Up to three regions are named. Beyond that the note counts them, and the
// target page's per-region drilldown names the rest.
const regionListOf = (rs) =>
  rs.length > 3
    ? `${rs.length} regions`
    : rs.length === 1
      ? rs[0]
      : `${rs.slice(0, -1).join(', ')} and ${rs.at(-1)}`

/** "B against eu-south-2 and me-central-1", or "" when the letter holds. */
export function regionalLetterOf(gap) {
  return gap ? gap.map(({ letter, regions }) => `${letter} against ${regionListOf(regions)}`).join('; ') : ''
}

/** The whole note, for surfaces that print it as plain text. */
export function regionalClauseOf(gap) {
  return gap ? `${regionalLetterOf(gap)}, ${REGIONAL_CAUSE}` : ''
}

// The label the baseline wears where every other row wears a letter. Real
// DynamoDB is what a grade measures distance from, so grading it against itself
// seats the yardstick in a band an engine had to earn its way into and the top
// of the table stops meaning what it says. Its two figures still publish: they
// are the definition the rest of the column is read against. Every surface
// reads this one constant - the results table, the badges and the data
// endpoints - so none of them can grade the baseline while another declines to.
export const BASELINE_LABEL = 'baseline'

// The label a row wears when it has figures nobody can grade: the run got no
// answer to a test, or the target implements nothing. gradeOf returns it as
// the qualifier of a letterless grade, and the table and the badges print it.
export const NOT_SCORED_LABEL = 'not scored'

// The same decision in the shape `gradeOf` returns, for consumers that read a
// grade object per row. It reuses the null-letter case they already handle for
// an unscored target, with a qualifier that says which of the two it is.
export const BASELINE_GRADE = Object.freeze({
  letter: null,
  qualifier: BASELINE_LABEL,
  band: 'none',
  capped: false,
  capAt: null,
})
