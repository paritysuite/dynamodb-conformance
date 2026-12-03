import { isEmulator } from './aws-config.js'
import { cleanupAllTablesOnce, provisionDeclaredTables } from './helpers.js'
import { IndeterminateError, indeterminateFrom } from './indeterminate.js'
import {
  ABANDON_PROVISIONING_AFTER,
  clearIndeterminateMarker,
  noteProvisioningFailed,
  noteProvisioningSucceeded,
  provisioningAbandoned,
  recordRunLevel,
  stampIndeterminateMarker,
  stampUnanswered,
} from './indeterminate-sink.js'
import { clearObservedMarker } from './observation-sink.js'
import { PROVISIONING_HOOK_TIMEOUT_MS } from './client.js'

// Provision the tables this test file declared.
//
// vitest 4 runs this beforeAll per test file, and it does not run at all for a
// file whose tests were all filtered out - which is what keeps an excluded
// axis from creating its tables. Both steps are guarded in src/helpers.ts:
// tables are memoised by name, the sweep separately so it stays one pass at
// run start. Final teardown runs once in src/global-teardown.ts.
//
// The hook's second argument is the test file. Vitest requires the first, the
// fixture context, to be written as a destructuring pattern, hence `{}`.
beforeAll(async ({}, file) => {
  // On an emulator, mark every test in the file unanswered before anything
  // can fail. The beforeEach below clears the mark as each test starts, so it
  // stays only on a test that never starts: one under a beforeAll, here or in
  // the file, that threw or ran out of time. Vitest reports those as skipped,
  // and this is the one point before that where a mark can still reach the
  // results (see stampUnanswered). Real DynamoDB keeps its rule: such a test
  // stays a skip, and a provisioning failure is recorded for the whole run.
  if (isEmulator) stampUnanswered(file, 'setup-failed')
  try {
    // A target that has failed provisioning this many files running is
    // unreachable for this run, and the first of those failures already
    // recorded it (src/indeterminate-sink.ts). Attempting again cannot change
    // the run's verdict and costs another full retry budget, so the remaining
    // files give up immediately - see ABANDON_PROVISIONING_AFTER for why the retry is bounded
    // rather than removed.
    if (provisioningAbandoned()) {
      throw new IndeterminateError(
        'transport',
        `provisioning abandoned: ${ABANDON_PROVISIONING_AFTER} consecutive failed observations`,
      )
    }
    await cleanupAllTablesOnce()
    await provisionDeclaredTables()
    noteProvisioningSucceeded()
  } catch (e: unknown) {
    // Vitest does not retry beforeAll, so a provisioning failure takes out
    // this file and no test in it executes to annotate itself. When the
    // failure is a failed observation (a slow region, a transport fault)
    // rather than a real answer, record it at run level so a run that never
    // provisions reads as "this region produced nothing" instead of several
    // hundred behavioural disagreements. On an emulator the file's tests are
    // already marked unanswered (above); this gives them the reason, which is
    // how they read once another file has provisioned (see
    // src/indeterminate-sink.ts).
    const indeterminate = indeterminateFrom(e)
    if (indeterminate) {
      noteProvisioningFailed()
      if (isEmulator) stampUnanswered(file, indeterminate.reason)
      recordRunLevel({
        reason: indeterminate.reason,
        phase: 'provisioning',
        message: indeterminate.message,
      })
    }
    throw e
  }
}, PROVISIONING_HOOK_TIMEOUT_MS)

// Clear both task.meta markers at the start of every attempt. task.meta lives
// on the task, not the attempt, and the real-AWS job runs with retry enabled: a
// marker stamped on a failing first attempt would otherwise survive into a
// passing retry - an indeterminate marker silently demoting a healthy test out
// of the denominator, a stale observation misreporting what the retry saw.
// This is also what lifts the emulator's setup-failed mark from a test that
// gets as far as starting.
beforeEach((ctx) => {
  clearIndeterminateMarker(ctx.task)
  clearObservedMarker(ctx.task)
})

// Stamp the marker when the attempt that just finished failed on a failed
// observation (a timeout, Vitest's own test timeout included, a
// retry-exhausted throttle or a transport fault) rather than a real answer. The JSON reporter serialises task.meta into the results file,
// which is how the classifier later tells the two kinds of red apart.
afterEach((ctx) => {
  stampIndeterminateMarker(ctx.task)
})
