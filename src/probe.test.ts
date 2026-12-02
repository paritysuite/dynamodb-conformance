import { DynamoDBServiceException } from '@aws-sdk/client-dynamodb'
import {
  declinesPartiql,
  declinesUnsupported,
  isServerFault,
  probeSupport,
  RETRY_PAUSE_MS,
  skipIfDeclined,
  SUPPORTED,
  type ProbeOutcome,
} from './probe.js'
import { indeterminateFrom } from './indeterminate.js'
import {
  probeTransactGet,
  probeTransactWrite,
  transactGetProbeInput,
  transactWriteProbeInput,
} from './infra.js'

// The probe wrapper, decided from the error shapes a target actually returns.
// Every case names `emulator` explicitly: the tooling config sets no endpoint,
// so the module default would read every case as real AWS.

/**
 * What the SDK throws when a 500 arrives with an HTML body, as recorded in a
 * committed results file ("SyntaxError: Unexpected token '<', "<html>..." is
 * not valid JSON / Deserialization error: ...") and reproduced against a stub
 * server: a SyntaxError with the status on $metadata and no $fault.
 */
function html500(): Error {
  const e = new SyntaxError(
    `Unexpected token '<', "<html>\n<he"... is not valid JSON\n  Deserialization error: to see the raw response, inspect the hidden field {error}.$response on this object.`,
  )
  Object.assign(e, { $metadata: { httpStatusCode: 500, attempts: 3 } })
  return e
}

function serviceError(name: string, status: number, message = name): DynamoDBServiceException {
  return new DynamoDBServiceException({
    name,
    message,
    $fault: status >= 500 ? 'server' : 'client',
    $metadata: { httpStatusCode: status },
  })
}

/** Stands in for the pause before a second attempt, so no test waits. */
const noPause = async () => {}

/** A call that throws each of `errors` in turn, then succeeds. */
function sequence(...errors: unknown[]) {
  const call = vi.fn(async () => {
    if (call.mock.calls.length <= errors.length) throw errors[call.mock.calls.length - 1]
    return {}
  })
  return call
}

describe('isServerFault', () => {
  it('reads an unparseable HTML 500 as a server fault', () => {
    expect(isServerFault(html500())).toBe(true)
  })

  it('reads a JSON 500 and a 503 as server faults', () => {
    expect(isServerFault(serviceError('InternalServerError', 500))).toBe(true)
    expect(isServerFault(serviceError('ServiceUnavailable', 503))).toBe(true)
  })

  it('reads an unparseable body as a server fault whatever its status', () => {
    const e = html500()
    Object.assign(e, { $metadata: { httpStatusCode: 200 } })
    expect(isServerFault(e)).toBe(true)
  })

  it('does not read 501, a throttle, a client error or a transport failure as one', () => {
    expect(isServerFault(serviceError('NotImplemented', 501))).toBe(false)
    expect(isServerFault(serviceError('ThrottlingException', 400))).toBe(false)
    expect(isServerFault(serviceError('ThrottlingException', 503))).toBe(false)
    expect(isServerFault(Object.assign(new Error('slow down'), { $metadata: { httpStatusCode: 503 }, $retryable: { throttling: true } }))).toBe(false)
    expect(isServerFault(serviceError('ValidationException', 400))).toBe(false)
    expect(isServerFault(serviceError('ResourceNotFoundException', 400))).toBe(false)
    expect(isServerFault(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }))).toBe(false)
    expect(isServerFault(Object.assign(new Error('timed out'), { name: 'TimeoutError' }))).toBe(false)
    expect(isServerFault(new SyntaxError('Unexpected token in test code'))).toBe(false)
    expect(isServerFault(null)).toBe(false)
  })
})

describe('probeSupport on an emulator', () => {
  const emulator = true

  it('declines on an HTML 500 at both attempts, saying why', async () => {
    const call = sequence(html500(), html500())
    const outcome = await probeSupport(call, { emulator, pause: noPause })
    expect(outcome.kind).toBe('server-fault')
    expect(call).toHaveBeenCalledTimes(2)
    expect(outcome.kind === 'server-fault' && outcome.message).toMatch(/^SyntaxError \(HTTP 500\): Unexpected token/)
  })

  it('runs the block when the second attempt succeeds', async () => {
    const call = sequence(html500())
    expect(await probeSupport(call, { emulator, pause: noPause })).toEqual(SUPPORTED)
    expect(call).toHaveBeenCalledTimes(2)
  })

  it('does not decline on a 500 then a ValidationException', async () => {
    const call = sequence(html500(), serviceError('ValidationException', 400))
    expect(await probeSupport(call, { emulator, pause: noPause })).toEqual(SUPPORTED)
  })

  it('declines ordinarily on a 500 then an unsupported fault', async () => {
    const call = sequence(html500(), serviceError('UnknownOperationException', 400))
    expect(await probeSupport(call, { emulator, pause: noPause })).toEqual({ kind: 'unsupported' })
  })

  it('does not decline or retry on a throttle, a ValidationException or a ResourceNotFoundException', async () => {
    for (const err of [
      serviceError('ThrottlingException', 400),
      serviceError('ProvisionedThroughputExceededException', 400),
      serviceError('ValidationException', 400),
      serviceError('ResourceNotFoundException', 400),
    ]) {
      const call = sequence(err, err)
      expect(await probeSupport(call, { emulator, pause: noPause })).toEqual(SUPPORTED)
      expect(call).toHaveBeenCalledTimes(1)
    }
  })

  it('does not decline on a refused connection, which says nothing about the feature', async () => {
    const refused = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })
    expect(await probeSupport(sequence(refused, refused), { emulator, pause: noPause })).toEqual(SUPPORTED)
  })

  it('does not decline on a server fault then a throttle', async () => {
    const call = sequence(html500(), serviceError('ThrottlingException', 400))
    expect(await probeSupport(call, { emulator, pause: noPause })).toEqual(SUPPORTED)
  })
})

describe('the pause before a second attempt', () => {
  /** Records the order of attempts and pauses. */
  function recorder(...errors: unknown[]) {
    const events: string[] = []
    const call = async () => {
      events.push('call')
      const err = errors[events.filter((e) => e === 'call').length - 1]
      if (err) throw err
      return {}
    }
    const pause = vi.fn(async (ms: number) => {
      events.push(`pause ${ms}`)
    })
    return { events, call, pause }
  }

  it('waits once, between the attempts, after a server fault on an emulator', async () => {
    const r = recorder(html500(), html500())
    await probeSupport(r.call, { emulator: true, pause: r.pause })
    expect(r.events).toEqual(['call', `pause ${RETRY_PAUSE_MS}`, 'call'])
    expect(RETRY_PAUSE_MS).toBe(1_000)
  })

  it('does not wait on real AWS, on success, on a decline or on any other error', async () => {
    const cases = [
      { emulator: false, errors: [html500()] },
      { emulator: true, errors: [] },
      { emulator: true, errors: [serviceError('UnknownOperationException', 400)] },
      { emulator: true, errors: [serviceError('ValidationException', 400)] },
      { emulator: true, errors: [serviceError('ThrottlingException', 400)] },
    ]
    for (const c of cases) {
      const r = recorder(...c.errors)
      await probeSupport(r.call, { emulator: c.emulator, pause: r.pause })
      expect(r.pause).not.toHaveBeenCalled()
      expect(r.events).toEqual(['call'])
    }
  })
})

describe('probeSupport on real AWS', () => {
  const emulator = false

  it('does not decline on a 500 at both attempts, and does not retry', async () => {
    const call = sequence(html500(), html500())
    expect(await probeSupport(call, { emulator, pause: noPause })).toEqual(SUPPORTED)
    expect(call).toHaveBeenCalledTimes(1)
  })

  it('still declines on an unsupported fault', async () => {
    const call = sequence(serviceError('UnknownOperationException', 400))
    expect(await probeSupport(call, { emulator, pause: noPause })).toEqual({ kind: 'unsupported' })
  })
})

describe("each probe's own decline rule, on emulators and AWS alike", () => {
  const everywhere = [true, false]

  it('declines UnknownOperationException, 501 and "not supported" under the default rule', async () => {
    for (const emulator of everywhere) {
      for (const err of [
        serviceError('UnknownOperationException', 400),
        serviceError('NotImplemented', 501),
        serviceError('ValidationException', 400, 'This operation is not supported'),
      ]) {
        expect(await probeSupport(sequence(err), { emulator, pause: noPause })).toEqual({ kind: 'unsupported' })
      }
    }
  })

  it('declines UnrecognizedClientException under the PartiQL rule only', async () => {
    for (const emulator of everywhere) {
      const err = serviceError('UnrecognizedClientException', 400)
      expect(await probeSupport(sequence(err), { emulator, pause: noPause, declines: declinesPartiql })).toEqual({ kind: 'unsupported' })
      expect(await probeSupport(sequence(err), { emulator, pause: noPause, declines: declinesUnsupported })).toEqual(SUPPORTED)
      expect(await probeSupport(sequence(err), { emulator, pause: noPause })).toEqual(SUPPORTED)
    }
  })

  it('declines a ValidationException under a rule that says so, and not otherwise', async () => {
    const declinesValidation = (e: unknown) =>
      declinesUnsupported(e) || (e instanceof Error && e.name === 'ValidationException')
    for (const emulator of everywhere) {
      const err = serviceError('ValidationException', 400)
      expect(await probeSupport(sequence(err), { emulator, pause: noPause, declines: declinesValidation })).toEqual({ kind: 'unsupported' })
      expect(await probeSupport(sequence(err), { emulator, pause: noPause })).toEqual(SUPPORTED)
    }
  })
})

describe('the transaction probes', () => {
  const emulator = true
  const probes = [
    ['TransactGetItems', probeTransactGet],
    ['TransactWriteItems', probeTransactWrite],
  ] as const

  /** A target whose answer depends only on whether TransactItems is empty. */
  function target(onEmpty: unknown, onWellFormed: unknown) {
    return {
      send: vi.fn(async (command: { input: { TransactItems?: unknown[] } }) => {
        throw (command.input.TransactItems ?? []).length === 0 ? onEmpty : onWellFormed
      }),
    }
  }

  it('send a well-formed request against a table that does not exist', () => {
    for (const input of [transactGetProbeInput(), transactWriteProbeInput()]) {
      expect(input.TransactItems).toHaveLength(1)
    }
    expect(transactGetProbeInput().TransactItems?.[0].Get?.TableName).toMatch(/transact_probe_absent$/)
    // A ConditionCheck writes nothing, whatever the target answers.
    expect(Object.keys(transactWriteProbeInput().TransactItems?.[0] ?? {})).toEqual(['ConditionCheck'])
  })

  it('run the block on a target that crashes on an empty list but answers a well-formed one', async () => {
    for (const [name, probe] of probes) {
      const fake = target(serviceError('InternalServerError', 500), serviceError('ResourceNotFoundException', 400))
      expect(await probeSupport(() => probe(fake), { emulator, pause: noPause }), name).toEqual(SUPPORTED)
    }
  })

  it('read the 4xx answers a supporting target gives as supported', async () => {
    for (const [name, probe] of probes) {
      for (const err of [
        serviceError('ResourceNotFoundException', 400, 'Requested resource not found'),
        serviceError('ValidationException', 400),
        serviceError('TransactionCanceledException', 400),
      ]) {
        expect(await probeSupport(() => probe(target(err, err)), { emulator, pause: noPause }), `${name} ${err.name}`).toEqual(SUPPORTED)
      }
    }
  })

  it('still decline on a target that crashes on every request', async () => {
    for (const [name, probe] of probes) {
      const fault = serviceError('InternalServerError', 500)
      const outcome = await probeSupport(() => probe(target(fault, fault)), { emulator, pause: noPause })
      expect(outcome.kind, name).toBe('server-fault')
    }
  })
})

describe('the mid-test reading of a 500 is unchanged', () => {
  it('a 500 inside a test is still a failed observation, not a decline', () => {
    expect(indeterminateFrom(html500())?.reason).toBe('transport')
    expect(indeterminateFrom(serviceError('InternalServerError', 500))?.reason).toBe('transport')
  })
})

describe('skipIfDeclined', () => {
  function ctx(meta: Record<string, unknown> = {}) {
    return { skip: vi.fn(), task: { meta } }
  }

  it('marks and skips on a server-fault decline', () => {
    const c = ctx()
    skipIfDeclined(c, { kind: 'server-fault', message: 'SyntaxError (HTTP 500): boom' })
    expect(c.skip).toHaveBeenCalledOnce()
    expect(c.task.meta).toEqual({ probeServerFault: { message: 'SyntaxError (HTTP 500): boom' } })
  })

  it('skips without a marker on an ordinary decline', () => {
    const c = ctx()
    skipIfDeclined(c, { kind: 'unsupported' })
    expect(c.skip).toHaveBeenCalledOnce()
    expect(c.task.meta).toEqual({})
  })

  it('neither skips nor marks when supported, and clears a stale marker', () => {
    const c = ctx({ probeServerFault: { message: 'from an earlier attempt' } })
    skipIfDeclined(c, SUPPORTED as ProbeOutcome)
    expect(c.skip).not.toHaveBeenCalled()
    expect(c.task.meta).toEqual({})
  })
})
