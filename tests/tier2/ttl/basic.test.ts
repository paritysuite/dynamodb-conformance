import {
  CreateTableCommand,
  DescribeTimeToLiveCommand,
  DynamoDBServiceException,
  UpdateTimeToLiveCommand,
} from '@aws-sdk/client-dynamodb'
import { ddb } from '../../../src/client.js'
import { skipUnlessSupported } from '../../../src/infra.js'
import { indeterminateFrom } from '../../../src/indeterminate.js'
import {
  uniqueTableName,
  waitUntilActive,
  deleteTable,
  expectDynamoError,
  absentTableName,
  withBody,
} from '../../../src/helpers.js'

/** Create a simple hash-only table for TTL tests */
async function createSimpleTable(name: string): Promise<void> {
  await ddb.send(
    new CreateTableCommand({
      TableName: name,
      AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
      KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
      BillingMode: 'PAY_PER_REQUEST',
    }),
  )
  await waitUntilActive(name)
}

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** The whole message, not a part of it. */
const exactly = (text: string): RegExp => new RegExp(`^${escapeRegExp(text)}$`)

/** What DescribeTimeToLive reports for a table. */
async function ttlOf(TableName: string) {
  return (await ddb.send(new DescribeTimeToLiveCommand({ TableName }))).TimeToLiveDescription
}

const enableTtl = (TableName: string, AttributeName: string) =>
  ddb.send(new UpdateTimeToLiveCommand({ TableName, TimeToLiveSpecification: { Enabled: true, AttributeName } }))

const disableTtl = (TableName: string, AttributeName: string) =>
  ddb.send(new UpdateTimeToLiveCommand({ TableName, TimeToLiveSpecification: { Enabled: false, AttributeName } }))

// An attribute name may be 255 characters long.
const NAME_OF_255 = 'a'.repeat(255)
const NAME_OF_256 = 'a'.repeat(256)
const NAME_TOO_LONG =
  `1 validation error detected: Value '${NAME_OF_256}' at 'timeToLiveSpecification.attributeName' ` +
  'failed to satisfy constraint: Member must have length less than or equal to 255'

describe('TTL — basic', { tags: ['ttl', 'control-plane'] }, () => {
  // A missing table is a rejection on an implementing target; read-only.
  skipUnlessSupported(() =>
    ddb.send(new DescribeTimeToLiveCommand({ TableName: 'ttl-support-probe' })))

  const tablesToCleanup: string[] = []

  afterAll(async () => {
    await Promise.all(tablesToCleanup.map(deleteTable))
  })

  it('enables TTL on a table', async () => {
    const name = uniqueTableName('ttl_enable')
    tablesToCleanup.push(name)
    await createSimpleTable(name)

    const res = await ddb.send(
      new UpdateTimeToLiveCommand({
        TableName: name,
        TimeToLiveSpecification: {
          Enabled: true,
          AttributeName: 'ttl',
        },
      }),
    )

    expect(res.TimeToLiveSpecification).toBeDefined()
    expect(res.TimeToLiveSpecification!.Enabled).toBe(true)
    expect(res.TimeToLiveSpecification!.AttributeName).toBe('ttl')
  })

  it('DescribeTimeToLive returns ENABLED status and correct attribute name after enabling', async () => {
    const name = uniqueTableName('ttl_describe_enabled')
    tablesToCleanup.push(name)
    await createSimpleTable(name)

    await ddb.send(
      new UpdateTimeToLiveCommand({
        TableName: name,
        TimeToLiveSpecification: {
          Enabled: true,
          AttributeName: 'ttl',
        },
      }),
    )

    const desc = await ddb.send(
      new DescribeTimeToLiveCommand({ TableName: name }),
    )

    expect(desc.TimeToLiveDescription).toBeDefined()
    expect(['ENABLED', 'ENABLING']).toContain(
      desc.TimeToLiveDescription!.TimeToLiveStatus,
    )
    expect(desc.TimeToLiveDescription!.AttributeName).toBe('ttl')
  })

  it('DescribeTimeToLive returns DISABLED on a table with no TTL configured', async () => {
    const name = uniqueTableName('ttl_describe_disabled')
    tablesToCleanup.push(name)
    await createSimpleTable(name)

    const desc = await ddb.send(
      new DescribeTimeToLiveCommand({ TableName: name }),
    )

    expect(desc.TimeToLiveDescription).toBeDefined()
    expect(desc.TimeToLiveDescription!.TimeToLiveStatus).toBe('DISABLED')
  })

  it('enables TTL with a different attribute name', async () => {
    const name = uniqueTableName('ttl_custom_attr')
    tablesToCleanup.push(name)
    await createSimpleTable(name)

    const res = await ddb.send(
      new UpdateTimeToLiveCommand({
        TableName: name,
        TimeToLiveSpecification: {
          Enabled: true,
          AttributeName: 'expiresAt',
        },
      }),
    )

    expect(res.TimeToLiveSpecification!.AttributeName).toBe('expiresAt')
    expect(res.TimeToLiveSpecification!.Enabled).toBe(true)

    const desc = await ddb.send(
      new DescribeTimeToLiveCommand({ TableName: name }),
    )
    expect(desc.TimeToLiveDescription!.AttributeName).toBe('expiresAt')
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/update-ttl-attribute-name-exceeding-max-length-rejected
  it('refuses a 256-character attribute name and accepts one of 255', async () => {
    const name = uniqueTableName('ttl_name_length')
    tablesToCleanup.push(name)
    await createSimpleTable(name)

    await expectDynamoError(() => enableTtl(name, NAME_OF_256), 'ValidationException', exactly(NAME_TOO_LONG))
    expect((await ttlOf(name))?.TimeToLiveStatus).toBe('DISABLED')

    const res = await enableTtl(name, NAME_OF_255)
    expect(res.TimeToLiveSpecification).toEqual({ Enabled: true, AttributeName: NAME_OF_255 })
    expect((await ttlOf(name))?.AttributeName).toBe(NAME_OF_255)
  })
})

describe('TTL — validation', { tags: ['ttl', 'control-plane', 'negative-path'] }, () => {
  // A missing table is a rejection on an implementing target; read-only.
  skipUnlessSupported(() =>
    ddb.send(new DescribeTimeToLiveCommand({ TableName: 'ttl-support-probe' })))

  const tablesToCleanup: string[] = []

  afterAll(async () => {
    await Promise.all(tablesToCleanup.map(deleteTable))
  })

  it('rejects empty attribute name', async () => {
    const name = uniqueTableName('ttl_empty_attr')
    tablesToCleanup.push(name)
    await createSimpleTable(name)

    await expectDynamoError(
      () =>
        ddb.send(
          new UpdateTimeToLiveCommand({
            TableName: name,
            TimeToLiveSpecification: {
              Enabled: true,
              AttributeName: '',
            },
          }),
        ),
      'ValidationException',
    )
  })

  it('rejects UpdateTimeToLive on non-existent table', async () => {
    await expectDynamoError(
      () =>
        ddb.send(
          new UpdateTimeToLiveCommand({
            TableName: absentTableName('nonexistent_table'),
            TimeToLiveSpecification: {
              Enabled: true,
              AttributeName: 'ttl',
            },
          }),
        ),
      'ResourceNotFoundException',
    )
  })

  it('rejects DescribeTimeToLive on non-existent table', async () => {
    // A too-lenient target returns a result for a missing table; AWS throws.
    await expectDynamoError(
      () =>
        ddb.send(
          new DescribeTimeToLiveCommand({
            TableName: absentTableName('nonexistent_table'),
          }),
        ),
      'ResourceNotFoundException',
    )
  })
})

// What a table answers once TTL is enabled on it. Every request here is refused
// and leaves the setting alone, so the tests share one table. The table reports
// ENABLED as soon as the first UpdateTimeToLive returns, and answers the same
// way from then on. Captured in eu-west-2 and us-west-2, 2026-11-30.
describe('TTL — changes to a table with TTL enabled', { tags: ['ttl', 'control-plane', 'negative-path'] }, () => {
  // A missing table is a rejection on an implementing target; read-only.
  skipUnlessSupported(() =>
    ddb.send(new DescribeTimeToLiveCommand({ TableName: 'ttl-support-probe' })))

  const tablesToCleanup: string[] = []

  afterAll(async () => {
    await Promise.all(tablesToCleanup.map(deleteTable))
  })

  /** A table with TTL enabled on `ttl`. */
  async function enabledTable(base: string): Promise<string> {
    const name = uniqueTableName(base)
    tablesToCleanup.push(name)
    await createSimpleTable(name)
    await enableTtl(name, 'ttl')
    return name
  }

  // Made by the first test that asks, so a failure to make it fails that test
  // and the ones after it, and a target without TTL is skipped before it is made.
  let shared: Promise<string> | undefined
  const sharedTable = (): Promise<string> => (shared ??= enabledTable('ttl_enabled'))

  async function expectStillEnabledOnTtl(name: string): Promise<void> {
    const desc = await ttlOf(name)
    expect(['ENABLED', 'ENABLING']).toContain(desc?.TimeToLiveStatus)
    expect(desc?.AttributeName).toBe('ttl')
  }

  it('refuses to enable TTL on the attribute it is already enabled on', async () => {
    const name = await sharedTable()

    await expectDynamoError(
      () => enableTtl(name, 'ttl'),
      'ValidationException',
      exactly('TimeToLive is already enabled'),
    )
    await expectStillEnabledOnTtl(name)
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/ttl-rename-while-enabled-rejected
  it('refuses to enable TTL on another attribute, naming the one it is enabled on', async () => {
    const name = await sharedTable()

    await expectDynamoError(
      () => enableTtl(name, 'expiresAt'),
      'ValidationException',
      exactly('TimeToLive is active on a different AttributeName: current AttributeName is ttl'),
    )
    await expectStillEnabledOnTtl(name)
  })

  // A disable has to name the attribute TTL is enabled on. Naming another one is
  // answered as the enable above is, not as a change made too soon.
  it('refuses to disable TTL under another attribute name', async () => {
    const name = await sharedTable()

    await expectDynamoError(
      () => disableTtl(name, 'expiresAt'),
      'ValidationException',
      exactly('TimeToLive is active on a different AttributeName: current AttributeName is ttl'),
    )
    await expectStillEnabledOnTtl(name)
  })

  // The length of the name is checked before the table's own setting is, so the
  // answer is the one a table with TTL disabled gives.
  it('refuses a 256-character attribute name for its length, not for naming another attribute', async () => {
    const name = await sharedTable()

    await expectDynamoError(() => enableTtl(name, NAME_OF_256), 'ValidationException', exactly(NAME_TOO_LONG))
    await expectStillEnabledOnTtl(name)
  })

  // DynamoDB takes one change to a table's TTL setting per interval, the
  // refusal's own word for it. The enable is that change, so nothing else can
  // be asked of this table afterwards and the table is this test's own.
  // ported from aws-emulator-evaluation-suite: dynamodb/ttl-disable-within-modification-interval-rejected
  it('refuses to disable TTL straight after enabling it', async () => {
    const name = uniqueTableName('ttl_second_change')
    tablesToCleanup.push(name)
    await createSimpleTable(name)
    const enabled = await enableTtl(name, 'ttl')
    expect(enabled.TimeToLiveSpecification).toEqual({ Enabled: true, AttributeName: 'ttl' })

    await expectDynamoError(
      () => disableTtl(name, 'ttl'),
      'ValidationException',
      exactly('Time to live has been modified multiple times within a fixed interval'),
    )
    await expectStillEnabledOnTtl(name)
  })
})

// What a table answers while TTL is disabled on it, which is how every table
// starts. Every request here is refused, so the tests share one table.
// Captured in eu-west-2 and us-west-2, 2026-11-30.
describe('TTL — refused changes to a table with TTL disabled', { tags: ['ttl', 'control-plane', 'negative-path'] }, () => {
  // A missing table is a rejection on an implementing target; read-only.
  skipUnlessSupported(() =>
    ddb.send(new DescribeTimeToLiveCommand({ TableName: 'ttl-support-probe' })))

  const tablesToCleanup: string[] = []

  afterAll(async () => {
    await Promise.all(tablesToCleanup.map(deleteTable))
  })

  // Made by the first test that asks, as the enabled table above is.
  let shared: Promise<string> | undefined
  const sharedTable = (): Promise<string> =>
    (shared ??= (async () => {
      const name = uniqueTableName('ttl_disabled')
      tablesToCleanup.push(name)
      await createSimpleTable(name)
      return name
    })())

  /** UpdateTimeToLive with this request body, sent as written. The SDK's types require every member. */
  const sendBody = (body: Record<string, unknown>) =>
    ddb.send(
      withBody(
        new UpdateTimeToLiveCommand({
          TableName: 'replaced-by-the-body',
          TimeToLiveSpecification: { Enabled: true, AttributeName: 'ttl' },
        }),
        body,
      ),
    )

  const missing = (member: string): string =>
    `Value null at '${member}' failed to satisfy constraint: Member must not be null`

  /** The message of the ValidationException a request is refused with. */
  async function refusal(send: () => Promise<unknown>): Promise<string> {
    let thrown: unknown
    try {
      await send()
    } catch (e: unknown) {
      thrown = e
    }
    if (thrown === undefined) throw new Error('expected ValidationException, but the request was accepted')
    // A throttle or a transport fault is no answer, and is reported as such.
    if (indeterminateFrom(thrown)) throw thrown
    expect(thrown).toBeInstanceOf(DynamoDBServiceException)
    expect((thrown as DynamoDBServiceException).name).toBe('ValidationException')
    return (thrown as DynamoDBServiceException).message
  }

  it('refuses to disable TTL that is already disabled', async () => {
    const name = await sharedTable()

    await expectDynamoError(
      () => disableTtl(name, 'ttl'),
      'ValidationException',
      exactly('TimeToLive is already disabled'),
    )
    expect((await ttlOf(name))?.TimeToLiveStatus).toBe('DISABLED')
  })

  it('refuses a TimeToLiveSpecification without Enabled', async () => {
    const name = await sharedTable()

    const message = await refusal(() =>
      sendBody({ TableName: name, TimeToLiveSpecification: { AttributeName: 'ttl' } }))
    expect(message).toBe(`1 validation error detected: ${missing('timeToLiveSpecification.enabled')}`)
    expect((await ttlOf(name))?.TimeToLiveStatus).toBe('DISABLED')
  })

  it('refuses a TimeToLiveSpecification without AttributeName', async () => {
    const name = await sharedTable()

    const message = await refusal(() =>
      sendBody({ TableName: name, TimeToLiveSpecification: { Enabled: true } }))
    expect(message).toBe(`1 validation error detected: ${missing('timeToLiveSpecification.attributeName')}`)
    expect((await ttlOf(name))?.TimeToLiveStatus).toBe('DISABLED')
  })

  // Both members are reported in one message. The order they are listed in is
  // not pinned: in other messages of this kind it differs from Region to Region.
  it('refuses a TimeToLiveSpecification with neither member, naming both', async () => {
    const name = await sharedTable()

    const message = await refusal(() => sendBody({ TableName: name, TimeToLiveSpecification: {} }))
    const envelope = '2 validation errors detected: '
    expect(message.startsWith(envelope)).toBe(true)
    expect(message.slice(envelope.length).split('; ').sort()).toEqual([
      missing('timeToLiveSpecification.attributeName'),
      missing('timeToLiveSpecification.enabled'),
    ])
  })

  it('refuses a request without a TimeToLiveSpecification', async () => {
    const name = await sharedTable()

    const message = await refusal(() => sendBody({ TableName: name }))
    expect(message).toBe(`1 validation error detected: ${missing('timeToLiveSpecification')}`)
  })

  // A request with a member missing is refused before the table is looked for.
  it('reports a missing member ahead of a table that does not exist', async () => {
    const message = await refusal(() =>
      sendBody({
        TableName: absentTableName('ttl_absent_table'),
        TimeToLiveSpecification: { AttributeName: 'ttl' },
      }))
    expect(message).toBe(`1 validation error detected: ${missing('timeToLiveSpecification.enabled')}`)
  })
})
