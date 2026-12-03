// Where the suite decides whether a target implements a feature.
//
// A capability probe skips a block of tests when the target declines the
// feature. Probes go through src/probe.ts, which adds the emulator-only reading
// of a server fault on two attempts as a decline. A probe written directly
// against isUnsupportedFault, or against the single-attempt
// supportsControlPlaneOp, bypasses that, so a target that crashes on a feature
// it lacks would score one unanswered test per case instead of a skip.
//
// This module finds every such direct call so a tooling test can hold the line:
// each one is either routed through src/probe.ts or named below with the
// reason it keeps a single attempt. Counting is by file rather than by line,
// so an edit that moves a call does not trip the guard, while one that adds a
// call does.

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

/**
 * Direct probe calls that stay as they are, by file, with how many each holds.
 * The count is exact: more means a new direct probe, fewer means the entry is
 * stale and should shrink.
 */
export const DIRECT_PROBE_ALLOW_LIST = {
  'src/infra.ts': {
    calls: 1,
    reason: 'supportsControlPlaneOp itself: the single-attempt check kept for per-test probes',
  },
  'src/indeterminate.ts': {
    calls: 1,
    reason: 'not a probe: mid-test classification, where "not implemented" must never read as a failed observation',
  },
  'src/vector.ts': {
    calls: 1,
    reason: 'the vector-index probe creates a table, so a second attempt could meet the first one',
  },
  'tests/tier2/streams/basic.test.ts': {
    calls: 3,
    reason: 'the streams setup provisions tables and waits on them; a fault there comes after the feature answered',
  },
  'tests/tier2/streams/history.test.ts': {
    calls: 1,
    reason: 'the probe is the whole stream-history setup, which writes and toggles streams',
  },
  'tests/tier2/streams/atTimestamp.test.ts': {
    calls: 1,
    reason: 'the first Streams call comes after provisioning a table with a stream, inside the same hook',
  },
  'tests/tier2/vectorSearch/validation.test.ts': {
    calls: 3,
    reason: 'setup after the vector-search probe has answered: two hooks that write items or build a table, and a catch around each item write',
  },
  'tests/tier2/vectorSearch/updateLifecycle.test.ts': {
    calls: 3,
    reason: 'catches inside tests after the block already ran, not a probe before it',
  },
  'tests/tier2/partiql/batchExecuteStatement.test.ts': {
    calls: 1,
    reason: 'a catch inside one test that skips that test alone',
  },
  'tests/tier3/error-messages/conditionalCheck.test.ts': {
    calls: 1,
    reason: 'probed per test, inside a block whose other tests must run regardless',
  },
  'tests/tier2/account/limits.test.ts': {
    calls: 2,
    reason: 'the probe calls are the reads the tests assert on, and any other error is rethrown',
  },
  'tests/tier2/kinesis/streamingDestination.test.ts': {
    calls: 1,
    reason: 'the probe runs after provisioning a table, inside the same hook',
  },
  'tests/tier2/export/exportImport.test.ts': {
    calls: 1,
    reason: 'the probe enables point-in-time recovery, a write',
  },
  'tests/tier2/contributorInsights/basic.test.ts': {
    calls: 1,
    reason: 'the probe runs after provisioning a table, inside the same hook',
  },
  'tests/tier2/backups/continuous.test.ts': {
    calls: 3,
    reason: 'two probes enable point-in-time recovery, a write; the third runs after provisioning a table',
  },
  'tests/tier2/backups/onDemand.test.ts': {
    calls: 1,
    reason: 'the probe runs after provisioning and writing to a table, inside the same hook',
  },
  'tests/tier2/resourcePolicy/basic.test.ts': {
    calls: 1,
    reason: 'the probe runs after provisioning a table, inside the same hook',
  },
}

// The wrapper and the predicate's own definition are where the calls belong.
const EXEMPT = new Set(['src/probe.ts', 'src/unsupported.ts'])

const DIRECT_CALL = /\b(isUnsupportedFault|supportsControlPlaneOp)\s*\(/g
const ROUTED_CALL = /\b(probeSupport|skipUnlessProbe|skipUnlessSupported|skipIfDeclined)\s*\(/g
const DEFINITION = /\bfunction\s+$/

/**
 * Source with comments blanked out, so a comment that names the predicate is
 * not counted as a call. Strings are left alone; none of the scanned files
 * spells a call inside one.
 */
export function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:\\])\/\/[^\n]*/g, (m, lead) => lead)
}

function countCalls(source, pattern) {
  const code = stripComments(source)
  let n = 0
  for (const m of code.matchAll(pattern)) {
    if (DEFINITION.test(code.slice(Math.max(0, m.index - 20), m.index))) continue
    n++
  }
  return n
}

function sourceFiles(root, dir) {
  const out = []
  for (const name of readdirSync(join(root, dir))) {
    const rel = join(dir, name)
    if (statSync(join(root, rel)).isDirectory()) out.push(...sourceFiles(root, rel))
    else if (rel.endsWith('.ts')) out.push(rel)
  }
  return out
}

/**
 * Every suite source file under `tests/` and `src/`, with its direct and
 * routed probe calls. The unit tests under `src/` are tooling, not the suite,
 * and are left out, as are the wrapper and the predicate's definition.
 */
export function scanProbeSites(root, dirs = ['tests', 'src']) {
  const files = dirs
    .flatMap((d) => sourceFiles(root, d))
    .map((p) => relative(root, join(root, p)))
    .filter((p) => !(p.startsWith('src/') && p.endsWith('.test.ts')))
    .filter((p) => !EXEMPT.has(p))
    .sort()
  return files.map((path) => {
    const source = readFileSync(join(root, path), 'utf8')
    return { path, direct: countCalls(source, DIRECT_CALL), routed: countCalls(source, ROUTED_CALL) }
  })
}

/**
 * The guard's findings: a file whose direct calls exceed its allow-list entry,
 * or an entry that no longer matches what the file holds.
 */
export function probeSiteViolations(sites, allowList = DIRECT_PROBE_ALLOW_LIST) {
  const problems = []
  const byPath = new Map(sites.map((s) => [s.path, s]))
  for (const s of sites) {
    const allowed = allowList[s.path]?.calls ?? 0
    if (s.direct > allowed) {
      problems.push(
        `${s.path}: ${s.direct} direct probe call(s), ${allowed} allowed. Route the probe through src/probe.ts, or name it in the allow-list with the reason it keeps a single attempt.`,
      )
    }
  }
  for (const [path, entry] of Object.entries(allowList)) {
    const held = byPath.get(path)?.direct ?? 0
    if (held < entry.calls) {
      problems.push(`${path}: allow-list says ${entry.calls} direct probe call(s), the file holds ${held}. Shrink the entry.`)
    }
  }
  return problems
}
