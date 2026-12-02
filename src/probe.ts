// Capability probes: "does the target implement this feature at all?"
//
// A probe makes one side-effect-free call before a block of tests and reads
// the outcome three ways:
//
// - supported: the call succeeded, or failed with a real answer (a validation
//   rejection, a not-found). The block runs.
// - unsupported: the error matched the probe's own decline rule, such as an
//   unsupported fault (src/unsupported.ts). The block is skipped as scope.
// - server-fault: on an emulator only, the call got a server fault on two
//   attempts, a second apart. The target crashes on the feature rather than saying it
//   does not implement it, and that is read as "not implemented" too, so the
//   block is skipped rather than counted as one unanswered test per case. The
//   skipped tests carry a marker (`meta.probeServerFault`) so the published
//   counts can tell these skips from a declared "not implemented".
//
// Real AWS never takes the server-fault path: a 5xx there is a failed
// observation, and the probe keeps reading it as "supported" so the tests run
// and record it as one. A throttle is never a decline, on either.
//
// The decline rule is the probe's own and is never widened here.
// isUnsupportedFault keeps its meaning because indeterminateFrom consults it
// mid-test; only this module adds the server-fault condition, and only around
// the probe call.
//
// Composite probes, which provision state or retry into a resource that may
// already exist, are not wrapped. They keep a single attempt and are named in
// scripts/lib/probe-sites.mjs with the reason.

import type { TaskMeta } from 'vitest'
import { isEmulator } from './aws-config.js'
import { indeterminateFrom } from './indeterminate.js'
import { isUnsupportedFault } from './unsupported.js'

declare module 'vitest' {
  interface TaskMeta {
    /**
     * Set on a test skipped because its capability probe got a server fault
     * on two attempts against an emulator. Absent on every other test,
     * including tests skipped by an ordinary decline.
     */
    probeServerFault?: { message: string }
  }
}

export type ProbeOutcome =
  | { kind: 'supported' }
  | { kind: 'unsupported' }
  | { kind: 'server-fault'; message: string }

export const SUPPORTED: ProbeOutcome = { kind: 'supported' }

/** A probe's own rule for "the target says it does not implement this". */
export type DeclineRule = (err: unknown) => boolean

/** The suite's definition of "not implemented" (src/unsupported.ts). */
export const declinesUnsupported: DeclineRule = (e) => isUnsupportedFault(e)

/**
 * The PartiQL probes' rule: an unsupported fault, or an
 * UnrecognizedClientException. The second is a credentials rejection rather
 * than an unsupported fault, but it is how at least one target declines
 * PartiQL, so the PartiQL probes have always accepted it.
 */
export const declinesPartiql: DeclineRule = (e) =>
  isUnsupportedFault(e) || (e instanceof Error && e.name === 'UnrecognizedClientException')

interface ErrorLike {
  name?: unknown
  message?: unknown
  $fault?: unknown
  $metadata?: { httpStatusCode?: unknown }
}

// The SDK's wording when a response body would not parse, such as an HTML
// error page where JSON was expected. The error surfaces as a SyntaxError
// whose message carries this line.
const DESERIALISATION = /Deserialization error/

/**
 * Whether an error is a server fault: a 5xx other than 501, an error the SDK
 * marks as the server's, or a response the SDK could not parse. Narrower than
 * the transport reason in src/indeterminate.ts on purpose: a refused
 * connection or a timeout says nothing about whether the target implements a
 * feature, so neither counts. A throttle never counts, whatever its status.
 */
export function isServerFault(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false
  if (indeterminateFrom(err)?.reason === 'throttle-exhausted') return false
  const e = err as ErrorLike
  const status = e.$metadata?.httpStatusCode
  // 501 is "not implemented", a definite answer the decline rule reads.
  if (status === 501) return false
  if (typeof status === 'number' && status >= 500 && status <= 599) return true
  if (e.$fault === 'server') return true
  const name = typeof e.name === 'string' ? e.name : ''
  const message = typeof e.message === 'string' ? e.message : ''
  return name === 'SyntaxError' && DESERIALISATION.test(message)
}

function messageOf(err: unknown): string {
  const e = (typeof err === 'object' && err !== null ? err : {}) as ErrorLike
  const name = typeof e.name === 'string' ? e.name : 'Error'
  const message = typeof e.message === 'string' ? e.message.split('\n')[0] : ''
  const status = e.$metadata?.httpStatusCode
  const text = `${name}${typeof status === 'number' ? ` (HTTP ${status})` : ''}: ${message}`
  return text.length > 200 ? `${text.slice(0, 199)}…` : text
}

/** How long an emulator gets to recover from a server fault before the
 * probe's second attempt, so a fault that clears in a moment is not read as
 * "not implemented". */
export const RETRY_PAUSE_MS = 1_000

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/**
 * Run a capability probe. `declines` is the probe's own rule and is checked
 * first on every attempt, so an ordinary decline never carries the marker. On
 * an emulator a server fault earns one more attempt after a short pause
 * (`pause`, injectable so tests do not wait), and a second server fault
 * declines; anything else on the second attempt is read the way the first
 * would have been.
 */
export async function probeSupport(
  call: () => Promise<unknown>,
  opts: { declines?: DeclineRule; emulator?: boolean; pause?: (ms: number) => Promise<void> } = {},
): Promise<ProbeOutcome> {
  const declines = opts.declines ?? declinesUnsupported
  const emulator = opts.emulator ?? isEmulator
  const pause = opts.pause ?? sleep
  try {
    await call()
    return SUPPORTED
  } catch (first) {
    if (declines(first)) return { kind: 'unsupported' }
    if (!emulator || !isServerFault(first)) return SUPPORTED
  }
  await pause(RETRY_PAUSE_MS)
  try {
    await call()
    return SUPPORTED
  } catch (second) {
    if (declines(second)) return { kind: 'unsupported' }
    if (isServerFault(second)) return { kind: 'server-fault', message: messageOf(second) }
    return SUPPORTED
  }
}

interface SkipContext {
  skip: (note?: string) => void
  task: { meta: TaskMeta }
}

/**
 * Skip the current test when its probe declined, stamping the server-fault
 * marker first when that was why. Call from `beforeEach`. The marker lives on
 * the task rather than the attempt, so it is cleared whenever the probe did
 * not decline on a server fault.
 */
export function skipIfDeclined(ctx: SkipContext, outcome: ProbeOutcome): void {
  if (outcome.kind === 'server-fault') {
    ctx.task.meta.probeServerFault = { message: outcome.message }
  } else {
    delete ctx.task.meta.probeServerFault
  }
  if (outcome.kind !== 'supported') ctx.skip()
}

/**
 * Register the probe-and-skip pattern for the enclosing describe block: run
 * the probe once in `beforeAll`, and skip every test in the block if it
 * declined.
 */
export function skipUnlessProbe(
  call: () => Promise<unknown>,
  opts: { declines?: DeclineRule } = {},
): void {
  let outcome: ProbeOutcome = SUPPORTED
  beforeAll(async () => {
    outcome = await probeSupport(call, opts)
  })
  beforeEach((ctx) => skipIfDeclined(ctx, outcome))
}
