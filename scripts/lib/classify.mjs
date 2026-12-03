// The classification chokepoint: raw results in, four-way verdicts out.
//
// Turns a Vitest JSON document plus its indeterminate sidecar into a per-test
// verdict: pass, fail, skip, or indeterminate. Everything downstream (scoring,
// the results table, the badges, split detection) consumes these verdicts;
// nothing downstream may read `assertionResults[].status` directly, because
// the raw status cannot tell a failed observation from a real failure - an
// indeterminate test still records `status: "failed"`, and only the
// `meta.indeterminate` marker (or the run-level sidecar) tells the two kinds
// of red apart.
//
// The four verdicts are two kinds of answer and two kinds of absence:
//   pass / fail       - the target answered; the answer matched, or didn't.
//   skip              - honest scope: the feature probe declined to run it.
//                       A skip carries `probeServerFault` when the probe
//                       declined because an emulator crashed on it twice
//                       (src/probe.ts), so the count of those can be
//                       published beside coverage. It is still a skip.
//   indeterminate     - a failed observation: timeout, exhausted throttle,
//                       transport fault. Nobody knows what the answer was.
//                       An indeterminate carries `rerun: { firstReason }` when
//                       the emulator re-run (scripts/rerun-unanswered.mjs)
//                       tried it again and got no answer on both attempts:
//                       `reason` is the second attempt's, `firstReason` the
//                       first's. A test the re-run answered carries the same
//                       `meta.rerun` marker in the results file, but reads as an
//                       ordinary pass or fail here.
// A skip and an indeterminate are different absences and the distinction is
// load-bearing: a skip is a property of the target and is excluded from what
// it implements, while an indeterminate is a property of the run. On an
// emulator an indeterminate counts as a fail (axesOf in score.mjs); against
// real DynamoDB it counts neither way.
//
// Takes documents, not paths, so the same function serves both namespaces:
// target results (results/<slug>.json) and per-region ground truth. Pure, with
// one import: the observation shape lives in registry.mjs next to
// sameObservation, so both sides of that comparison validate against the same
// definition.

import { isWellFormedObservation } from './registry.mjs'

const SKIP_STATUSES = new Set(['skipped', 'pending', 'todo', 'disabled'])

/**
 * Validate an indeterminate sidecar document. `null`/`undefined` means the
 * run wrote no sidecar (a clean run), which is the normal case. Anything else
 * must be the shape src/indeterminate-sink.ts writes; a malformed sidecar is
 * an error, never a silent "everything passed".
 */
function runLevelEntries(sidecar) {
  if (sidecar == null) return []
  if (typeof sidecar !== 'object' || !Array.isArray(sidecar.runLevel)) {
    throw new Error('malformed indeterminate sidecar: expected { runLevel: [...] }')
  }
  for (const entry of sidecar.runLevel) {
    if (typeof entry?.reason !== 'string' || entry.reason === '') {
      throw new Error('malformed indeterminate sidecar: entry without a reason')
    }
  }
  return sidecar.runLevel
}

/**
 * Validate a test's observed marker (src/observation-sink.ts): the target's
 * actual answer for a split behaviour, in the shape the split registry
 * records per-region answers. Returned as a spreadable fragment so absence
 * adds no key. Malformed is loud: per-region scoring compares the
 * observation against recorded answers, and a mangled one would silently
 * turn matches into misses.
 */
function observedEntry(ar) {
  const observed = ar.meta?.observed
  if (observed === undefined) return {}
  if (!isWellFormedObservation(observed)) {
    throw new Error(`malformed observed marker on ${ar.fullName}`)
  }
  return { observed }
}

/**
 * Validate a skipped test's server-fault marker (src/probe.ts) and return it
 * as a spreadable fragment, so a skip without one adds no key. Malformed is
 * loud, as for the other markers: a mangled one would miscount silently.
 */
function probeServerFaultEntry(ar) {
  const marker = ar.meta?.probeServerFault
  if (marker === undefined) return {}
  if (typeof marker !== 'object' || marker === null || typeof marker.message !== 'string') {
    throw new Error(`malformed probeServerFault marker on ${ar.fullName}`)
  }
  return { probeServerFault: { message: marker.message } }
}

/**
 * Validate a test's re-run marker (scripts/rerun-unanswered.mjs) and return
 * it as a spreadable fragment, so a test that was never re-run adds no key.
 */
function rerunEntry(ar) {
  const marker = ar.meta?.rerun
  if (marker === undefined) return {}
  if (typeof marker !== 'object' || marker === null || typeof marker.firstReason !== 'string' || marker.firstReason === '') {
    throw new Error(`malformed rerun marker on ${ar.fullName}`)
  }
  return { rerun: { firstReason: marker.firstReason } }
}

/**
 * Classify every test in a Vitest JSON document, merging the run's
 * indeterminate sidecar (or null when the run wrote none).
 *
 * Returns [{ file, fullName, title, verdict, observed?, reason?, rerun?, probeServerFault? }].
 * `observed` carries the target's recorded answer for a split behaviour, so
 * per-region scoring can compare it against each region's recorded answer.
 * `reason` is set only on indeterminate verdicts, carrying why the
 * observation failed and whether it failed at test or run level.
 * `rerun` is set only on indeterminate verdicts, for a test that got no answer
 * on the emulator re-run either, and carries the first attempt's reason.
 * `probeServerFault` is set only on skip verdicts, for a test whose capability
 * probe got a server fault on two attempts against an emulator.
 */
export function classifyResults(resultsDoc, sidecar = null) {
  if (!Array.isArray(resultsDoc?.testResults)) {
    throw new Error('not a Vitest JSON result: missing testResults')
  }
  const runLevel = runLevelEntries(sidecar)

  const verdicts = []
  for (const tr of resultsDoc.testResults) {
    for (const ar of tr.assertionResults ?? []) {
      verdicts.push({
        file: tr.name,
        fullName: ar.fullName,
        title: ar.title,
        ...observedEntry(ar),
        ...classifyOne(ar, runLevel),
      })
    }
  }
  return verdicts
}

function classifyOne(ar, runLevel) {
  // A run-level failure (provisioning never completed) means no test in the
  // run produced an observation, whatever its individual status.
  if (runLevel.length > 0) {
    return { verdict: 'indeterminate', reason: { ...runLevel[0], at: 'run' } }
  }

  // The test-level marker wins over the raw status in both directions: a
  // failed test with the marker is a failed observation, and a passed test
  // still carrying one (which the per-attempt clearing in src/setup.ts should
  // make impossible) must not be counted as a definite answer either.
  const marker = ar.meta?.indeterminate
  if (marker != null) {
    if (typeof marker.reason !== 'string' || marker.reason === '') {
      throw new Error(`malformed indeterminate marker on ${ar.fullName}`)
    }
    return { verdict: 'indeterminate', reason: marker, ...rerunEntry(ar) }
  }

  if (ar.status === 'passed') return { verdict: 'pass' }
  if (ar.status === 'failed') return { verdict: 'fail' }
  if (SKIP_STATUSES.has(ar.status)) return { verdict: 'skip', ...probeServerFaultEntry(ar) }
  throw new Error(`unrecognised test status "${ar.status}" on ${ar.fullName}`)
}
