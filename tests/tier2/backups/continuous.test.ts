import {
  DynamoDBServiceException,
  CreateTableCommand,
  DescribeTableCommand,
  PutItemCommand,
  UpdateItemCommand,
  DeleteItemCommand,
  ScanCommand,
  DescribeContinuousBackupsCommand,
  UpdateContinuousBackupsCommand,
  RestoreTableToPointInTimeCommand,
} from '@aws-sdk/client-dynamodb'
import { ddb } from '../../../src/client.js'
import {
  uniqueTableName,
  waitUntilActive,
  deleteTable,
  enablePitr,
  retryWhileBackupsEnabling,
  expectDynamoError,
  absentTableName,
} from '../../../src/helpers.js'
import { isUnsupportedFault, skipUnlessSupported } from '../../../src/infra.js'

// Continuous backups / point-in-time recovery. PITR is DISABLED by default and
// transitions to ENABLED once turned on. (ContinuousBackupsStatus is enabled
// asynchronously after table creation, so it is transient right after ACTIVE
// and not asserted here.) The restorable window opens the moment PITR is
// enabled, so a restore to the latest restorable time is accepted straight
// away; the restored table then takes minutes to become ACTIVE.

/**
 * Run `fn` on the first call and hand the same promise to every later one.
 * Several tests assert on one restore, and each awaits the work itself rather
 * than a hook, so a failed or timed-out step fails those tests instead of
 * skipping them. A failure is kept: a restore takes minutes, so it is not
 * attempted a second time.
 */
function once<T>(fn: () => Promise<T>): () => Promise<T> {
  let result: Promise<T> | undefined
  return () => (result ??= fn())
}

// A restore of a small table has taken from four minutes to fourteen; the
// ceiling leaves room for a slower one.
const RESTORE_CEILING_MS = 1_500_000

/**
 * Delete a table a restore created, if there is one. A restored table cannot
 * be deleted until it has finished being created, so wait that out first.
 */
async function deleteRestoredTable(name: string): Promise<void> {
  try {
    await ddb.send(new DescribeTableCommand({ TableName: name }))
  } catch {
    return
  }
  await waitUntilActive(name, RESTORE_CEILING_MS).catch(() => {})
  await deleteTable(name)
}

/**
 * The target's clock, to the second, read from the Date header of a
 * DescribeTable response. Writes placed either side of a restore time have to
 * be on the right side of it on the clock DynamoDB keeps, not the caller's.
 * A response with no usable Date header falls back to the local clock.
 */
async function serverTime(tableName: string): Promise<number> {
  const command = new DescribeTableCommand({ TableName: tableName })
  let header: string | undefined
  command.middlewareStack.add(
    (next) => async (args) => {
      const out = await next(args)
      header = (out.response as { headers?: Record<string, string> }).headers?.date
      return out
    },
    { step: 'deserialize', priority: 'low' },
  )
  await ddb.send(command)
  const parsed = Date.parse(header ?? '')
  return Number.isNaN(parsed) ? Math.floor(Date.now() / 1000) * 1000 : parsed
}

/** Wait until the target's clock reads `time` or later. */
async function serverTimeReaches(tableName: string, time: number): Promise<void> {
  while ((await serverTime(tableName)) < time) {
    await new Promise((r) => setTimeout(r, 500))
  }
}

/** A time as a restore refusal quotes it: milliseconds only when there are some. */
const quoted = (time: Date) => time.toISOString().replace('.000Z', 'Z')

/**
 * The refusal of a RestoreDateTime outside the restorable window. It quotes
 * the requested time and both ends of the window. The earlier end is a whole
 * second. The later end is the same second for the first five minutes after
 * PITR is enabled, then follows five minutes behind the clock and is quoted
 * with a fraction of a second. So only the shape of the ends is pinned,
 * unless the earlier one is given.
 */
function outsideWindow(table: string, requested: string, earliest?: string): RegExp {
  const second = '\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d'
  const literal = (text: string) => text.replace(/\./g, '\\.')
  return new RegExp(
    `^RestoreDateTime '${literal(requested)}' must be within EarliestRestorableDateTime ` +
      `'${earliest ?? `${second}Z`}' and LatestRestorableDateTime '${second}(\\.\\d+)?Z' for table '${table}'$`,
  )
}

describe('Continuous backups — PITR', { tags: ['backups', 'control-plane', 'cloud-only'] }, () => {
  const table = uniqueTableName('cb')
  let supported = true

  beforeAll(async () => {
    await ddb.send(
      new CreateTableCommand({
        TableName: table,
        AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
        KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
        BillingMode: 'PAY_PER_REQUEST',
      }),
    )
    await waitUntilActive(table)
    try {
      await ddb.send(new DescribeContinuousBackupsCommand({ TableName: table }))
    } catch (e) {
      if (isUnsupportedFault(e)) supported = false
      else throw e
    }
  }, 120_000)

  afterAll(async () => {
    await deleteTable(table) // deleting the table removes PITR with it
  })

  it('reports PITR DISABLED by default', async ({ skip }) => {
    if (!supported) return skip()
    const res = await ddb.send(new DescribeContinuousBackupsCommand({ TableName: table }))
    const d = res.ContinuousBackupsDescription!
    expect(d.PointInTimeRecoveryDescription?.PointInTimeRecoveryStatus).toBe('DISABLED')
  })

  it('enabling PITR transitions PointInTimeRecoveryStatus to ENABLED', async ({ skip }) => {
    if (!supported) return skip()
    await enablePitr(table)
    const res = await ddb.send(new DescribeContinuousBackupsCommand({ TableName: table }))
    expect(
      res.ContinuousBackupsDescription?.PointInTimeRecoveryDescription
        ?.PointInTimeRecoveryStatus,
    ).toBe('ENABLED')
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/server-side-point-in-time-recovery-enforced-after-enable
  it('reports the restorable window and a 35-day recovery period once PITR is enabled', async ({ skip }) => {
    if (!supported) return skip()
    await enablePitr(table)
    const res = await ddb.send(new DescribeContinuousBackupsCommand({ TableName: table }))
    const pitr = res.ContinuousBackupsDescription!.PointInTimeRecoveryDescription!
    expect(pitr.RecoveryPeriodInDays).toBe(35)
    expect(pitr.EarliestRestorableDateTime).toBeInstanceOf(Date)
    expect(pitr.LatestRestorableDateTime).toBeInstanceOf(Date)
    expect(pitr.EarliestRestorableDateTime!.getTime()).toBeLessThanOrEqual(
      pitr.LatestRestorableDateTime!.getTime(),
    )
  })

  it('UpdateContinuousBackups returns the description DescribeContinuousBackups reports', async ({ skip }) => {
    if (!supported) return skip()
    await enablePitr(table)
    // Enabling what is already enabled is accepted and answers the same way.
    const updated = await ddb.send(
      new UpdateContinuousBackupsCommand({
        TableName: table,
        PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
      }),
    )
    const pitr = updated.ContinuousBackupsDescription?.PointInTimeRecoveryDescription
    expect(pitr?.PointInTimeRecoveryStatus).toBe('ENABLED')
    expect(pitr?.RecoveryPeriodInDays).toBe(35)
    expect(pitr?.EarliestRestorableDateTime).toBeInstanceOf(Date)
    expect(pitr?.LatestRestorableDateTime).toBeInstanceOf(Date)
  })
})

describe('Continuous backups — validation', { tags: ['backups', 'control-plane', 'cloud-only', 'negative-path'] }, () => {
  const absent = absentTableName('cb_absent')
  const plain = uniqueTableName('cb_no_pitr')
  // Named as a restore target by requests that must be refused.
  const refused = uniqueTableName('cb_refused')

  // A missing table is a rejection on an implementing target, and it reads nothing.
  skipUnlessSupported(() =>
    ddb.send(new DescribeContinuousBackupsCommand({ TableName: absent })))

  beforeAll(async () => {
    await ddb.send(
      new CreateTableCommand({
        TableName: plain,
        AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
        KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
        BillingMode: 'PAY_PER_REQUEST',
      }),
    )
    await waitUntilActive(plain)
  }, 120_000)

  afterAll(async () => {
    await deleteRestoredTable(refused) // only exists if a restore was wrongly accepted
    await deleteTable(plain)
  }, RESTORE_CEILING_MS + 120_000)

  // ported from aws-emulator-evaluation-suite: dynamodb/describe-continuous-backups-deleted-table-rejected
  it('DescribeContinuousBackups on a table that does not exist throws TableNotFoundException', async () => {
    await expectDynamoError(
      () => ddb.send(new DescribeContinuousBackupsCommand({ TableName: absent })),
      'TableNotFoundException',
      `Table not found: ${absent}`,
    )
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/update-continuous-backups-nonexistent
  it('UpdateContinuousBackups on a table that does not exist throws TableNotFoundException', async () => {
    await expectDynamoError(
      () =>
        ddb.send(
          new UpdateContinuousBackupsCommand({
            TableName: absent,
            PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
          }),
        ),
      'TableNotFoundException',
      `Table not found: ${absent}`,
    )
  })

  it('RestoreTableToPointInTime from a table that does not exist throws TableNotFoundException', async () => {
    await expectDynamoError(
      () =>
        ddb.send(
          new RestoreTableToPointInTimeCommand({
            SourceTableName: absent,
            TargetTableName: refused,
            UseLatestRestorableTime: true,
          }),
        ),
      'TableNotFoundException',
      `Table not found: ${absent}`,
    )
  })

  it('RestoreTableToPointInTime from a table without PITR throws PointInTimeRecoveryUnavailableException', async () => {
    // Continuous backups are still being set up for a moment after a table is
    // created, and requests in that window get a different, retryable answer.
    await expectDynamoError(
      () =>
        retryWhileBackupsEnabling(() =>
          ddb.send(
            new RestoreTableToPointInTimeCommand({
              SourceTableName: plain,
              TargetTableName: refused,
              UseLatestRestorableTime: true,
            }),
          ),
        ),
      'PointInTimeRecoveryUnavailableException',
      `Point in time recovery is not enabled for table '${plain}'`,
    )
  })

  it('RestoreTableToPointInTime with neither RestoreDateTime nor UseLatestRestorableTime throws ValidationException', async () => {
    await expectDynamoError(
      () =>
        ddb.send(
          new RestoreTableToPointInTimeCommand({ SourceTableName: plain, TargetTableName: refused }),
        ),
      'ValidationException',
      'Invalid Request: Either one of RestoreDateTime or UseLatestRestorableTime must be specified, but not both',
    )
  })
})

// One restore to the latest restorable time, asserted on by several tests. The
// source is written before PITR is enabled and not afterwards, so the items a
// restore holds do not depend on how far the window has moved. The window
// opens on a whole second, and a restore to that second can leave out a write
// made just before PITR was enabled, so the writes are given a few seconds to
// fall clear of it.
describe('Continuous backups — point-in-time restore', { tags: ['backups', 'control-plane', 'cloud-only', 'slow'] }, () => {
  const source = uniqueTableName('pitr_src')
  const restoredName = uniqueTableName('pitr_restored')
  // Named as a restore target by requests that must be refused.
  const refused = uniqueTableName('pitr_refused')
  const items = ['a', 'b', 'c'].map((k) => ({ pk: { S: `item-${k}` }, data: { S: `value-${k}` } }))
  const timeout = RESTORE_CEILING_MS + 180_000
  let supported = true
  let sourceArn = ''

  beforeAll(async () => {
    await ddb.send(
      new CreateTableCommand({
        TableName: source,
        AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
        KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
        BillingMode: 'PAY_PER_REQUEST',
      }),
    )
    await waitUntilActive(source)
    sourceArn = (await ddb.send(new DescribeTableCommand({ TableName: source }))).Table!.TableArn!
    for (const Item of items) {
      await ddb.send(new PutItemCommand({ TableName: source, Item }))
    }
    await new Promise((r) => setTimeout(r, 5000))
    try {
      await enablePitr(source)
    } catch (e) {
      if (isUnsupportedFault(e)) supported = false
      else throw e
    }
  }, 180_000)

  afterAll(async () => {
    await deleteRestoredTable(restoredName)
    await deleteRestoredTable(refused) // only exists if a restore was wrongly accepted
    await deleteTable(source)
  }, 2 * RESTORE_CEILING_MS + 120_000)

  const restoreStarted = once(() =>
    ddb.send(
      new RestoreTableToPointInTimeCommand({
        SourceTableName: source,
        TargetTableName: restoredName,
        UseLatestRestorableTime: true,
      }),
    ),
  )

  const restored = once(async () => {
    await restoreStarted()
    // The ceiling expiring is a failed observation, and waitUntilActive types it as one.
    await waitUntilActive(restoredName, RESTORE_CEILING_MS)
    return (await ddb.send(new DescribeTableCommand({ TableName: restoredName }))).Table!
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/restore-to-point-in-time-invalid-time-rejected
  it('a RestoreDateTime before the restorable window throws InvalidRestoreTimeException', async ({ skip }) => {
    if (!supported) return skip()
    await expectDynamoError(
      () =>
        ddb.send(
          new RestoreTableToPointInTimeCommand({
            SourceTableName: source,
            TargetTableName: refused,
            RestoreDateTime: new Date('2000-01-01T00:00:00Z'),
          }),
        ),
      'InvalidRestoreTimeException',
      outsideWindow(source, '2000-01-01T00:00:00Z'),
    )
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/restore-invalid-time
  it('a RestoreDateTime after the restorable window throws InvalidRestoreTimeException', async ({ skip }) => {
    if (!supported) return skip()
    await expectDynamoError(
      () =>
        ddb.send(
          new RestoreTableToPointInTimeCommand({
            SourceTableName: source,
            TargetTableName: refused,
            RestoreDateTime: new Date('2100-01-01T00:00:00Z'),
          }),
        ),
      'InvalidRestoreTimeException',
      outsideWindow(source, '2100-01-01T00:00:00Z'),
    )
  })

  it('RestoreDateTime together with UseLatestRestorableTime throws ValidationException', async ({ skip }) => {
    if (!supported) return skip()
    await expectDynamoError(
      () =>
        ddb.send(
          new RestoreTableToPointInTimeCommand({
            SourceTableName: source,
            TargetTableName: refused,
            RestoreDateTime: new Date(),
            UseLatestRestorableTime: true,
          }),
        ),
      'ValidationException',
      'Invalid Request: Both RestoreDateTime and UseLatestRestorableTime cannot be set for ' +
        'point-in-time restore request. Please specify either RestoreDateTime time or UseLatestRestorableTime',
    )
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/restore-to-point-in-time-target-name-already-exists-rejected
  it('a restore to the name of an existing table throws TableAlreadyExistsException', async ({ skip }) => {
    if (!supported) return skip()
    await expectDynamoError(
      () =>
        ddb.send(
          new RestoreTableToPointInTimeCommand({
            SourceTableName: source,
            TargetTableName: source,
            UseLatestRestorableTime: true,
          }),
        ),
      'TableAlreadyExistsException',
      `Table already exists: ${source}`,
    )
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/restore-to-point-in-time-lifecycle
  it('a restore to the latest restorable time is accepted and reported as in progress', async ({ skip }) => {
    if (!supported) return skip()
    const accepted = (await restoreStarted()).TableDescription
    expect(accepted?.TableName).toBe(restoredName)
    expect(accepted?.TableStatus).toBe('CREATING')
    expect(accepted?.RestoreSummary?.RestoreInProgress).toBe(true)
    expect(accepted?.RestoreSummary?.SourceTableArn).toBe(sourceArn)
    expect(accepted?.RestoreSummary?.RestoreDateTime).toBeInstanceOf(Date)
  }, timeout)

  it('a second restore to a table still being restored throws TableInUseException', async ({ skip }) => {
    if (!supported) return skip()
    await restoreStarted()
    await expectDynamoError(
      () =>
        ddb.send(
          new RestoreTableToPointInTimeCommand({
            SourceTableName: source,
            TargetTableName: restoredName,
            UseLatestRestorableTime: true,
          }),
        ),
      'TableInUseException',
      `Table is in the process of being created: ${restoredName}`,
    )
  }, timeout)

  // ported from aws-emulator-evaluation-suite: dynamodb/restore-table-to-point-in-time-creates-active-table
  it('the restored table reaches ACTIVE with the key schema and billing mode of the source', async ({ skip }) => {
    if (!supported) return skip()
    const table = await restored()
    expect(table.TableStatus).toBe('ACTIVE')
    expect(table.KeySchema).toEqual([{ AttributeName: 'pk', KeyType: 'HASH' }])
    expect(table.AttributeDefinitions).toEqual([{ AttributeName: 'pk', AttributeType: 'S' }])
    expect(table.BillingModeSummary?.BillingMode).toBe('PAY_PER_REQUEST')
  }, timeout)

  it('the restored table holds the items of the source', async ({ skip }) => {
    if (!supported) return skip()
    await restored()
    const scan = await ddb.send(new ScanCommand({ TableName: restoredName, ConsistentRead: true }))
    expect(scan.Items).toHaveLength(items.length)
    expect(scan.Items).toEqual(expect.arrayContaining(items))
  }, timeout)

  it('the restored table has PITR DISABLED, whatever the source has', async ({ skip }) => {
    if (!supported) return skip()
    await restored()
    const res = await ddb.send(new DescribeContinuousBackupsCommand({ TableName: restoredName }))
    expect(
      res.ContinuousBackupsDescription?.PointInTimeRecoveryDescription?.PointInTimeRecoveryStatus,
    ).toBe('DISABLED')
  }, timeout)
})

// Two restores of one source table to moments in its past. The source is
// written in three rounds: before PITR is enabled, between the earliest
// restorable time and a noted time, and after the noted time. Each round
// leaves a different set of items, so a restore to the wrong moment cannot
// pass for the right one. Both restore times are whole seconds, and each round
// is kept five seconds clear of them on the target's own clock, so which side
// of a restore time a write fell on is never in question.
describe('Continuous backups — restore to a past time', { tags: ['backups', 'control-plane', 'cloud-only', 'slow'] }, () => {
  const source = uniqueTableName('pitr_past_src')
  const atNotedName = uniqueTableName('pitr_past_noted')
  const atEarliestName = uniqueTableName('pitr_past_earliest')
  // Named as a restore target by requests that must be refused.
  const refused = uniqueTableName('pitr_past_refused')
  // Each item's data names the round that last wrote it.
  const item = (key: string, round: string) => ({ pk: { S: `item-${key}` }, data: { S: round } })
  const whenEnabled = [item('a', 'first'), item('b', 'first'), item('c', 'first')]
  const atNotedTime = [item('a', 'second'), item('c', 'first'), item('d', 'second')]
  const GAP_MS = 5000
  // How long a restore to the noted time is retried while it is refused as too recent.
  const TOO_RECENT_MS = 420_000
  const timeout = RESTORE_CEILING_MS + TOO_RECENT_MS + 180_000
  // The rounds are spaced out over some fifteen seconds, and whichever test
  // runs first waits for them.
  const roundsTimeout = 120_000
  let supported = true
  // The target's clock just before and just after PITR was enabled.
  let beforeEnabling = 0
  let afterEnabling = 0

  const setData = (key: string, round: string) =>
    ddb.send(
      new UpdateItemCommand({
        TableName: source,
        Key: { pk: { S: `item-${key}` } },
        UpdateExpression: 'SET #d = :round',
        ExpressionAttributeNames: { '#d': 'data' },
        ExpressionAttributeValues: { ':round': { S: round } },
      }),
    )
  const remove = (key: string) =>
    ddb.send(new DeleteItemCommand({ TableName: source, Key: { pk: { S: `item-${key}` } } }))

  beforeAll(async () => {
    await ddb.send(
      new CreateTableCommand({
        TableName: source,
        AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
        KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
        BillingMode: 'PAY_PER_REQUEST',
      }),
    )
    await waitUntilActive(source)
    for (const Item of whenEnabled) {
      await ddb.send(new PutItemCommand({ TableName: source, Item }))
    }
    beforeEnabling = (await serverTime(source)) + GAP_MS
    await serverTimeReaches(source, beforeEnabling)
    try {
      await enablePitr(source)
    } catch (e) {
      if (isUnsupportedFault(e)) supported = false
      else throw e
    }
    afterEnabling = await serverTime(source)
  }, 180_000)

  afterAll(async () => {
    await deleteRestoredTable(atNotedName)
    await deleteRestoredTable(atEarliestName)
    await deleteRestoredTable(refused) // only exists if a restore was wrongly accepted
    await deleteTable(source)
  }, 3 * RESTORE_CEILING_MS + 120_000)

  // The second and third rounds of writes, with the noted time between them.
  const rounds = once(async () => {
    const res = await ddb.send(new DescribeContinuousBackupsCommand({ TableName: source }))
    const pitr = res.ContinuousBackupsDescription?.PointInTimeRecoveryDescription
    const earliest = pitr?.EarliestRestorableDateTime
    const latest = pitr?.LatestRestorableDateTime
    if (!earliest) throw new Error('DescribeContinuousBackups reported no EarliestRestorableDateTime')

    await serverTimeReaches(source, earliest.getTime() + GAP_MS)
    await ddb.send(new PutItemCommand({ TableName: source, Item: item('d', 'second') }))
    await setData('a', 'second')
    await remove('b')

    const noted = new Date((await serverTime(source)) + GAP_MS)
    await serverTimeReaches(source, noted.getTime() + GAP_MS)
    await ddb.send(new PutItemCommand({ TableName: source, Item: item('e', 'third') }))
    await setData('c', 'third')
    await remove('d')
    return { earliest, latest, noted }
  })

  const earliestStarted = once(async () =>
    ddb.send(
      new RestoreTableToPointInTimeCommand({
        SourceTableName: source,
        TargetTableName: atEarliestName,
        RestoreDateTime: (await rounds()).earliest,
      }),
    ),
  )

  // The noted time is only seconds old when its restore is requested, and
  // later than the LatestRestorableDateTime reported at that moment, which
  // stays at the enabling second for five minutes. DynamoDB accepts the restore
  // at once all the same, and the first test of this restore pins that. A
  // refusal of the time is retried for a few minutes even so, and kept, so that
  // what the restored table holds is still observed on a target that makes the
  // caller wait.
  const notedStarted = once(async () => {
    const { noted } = await rounds()
    const start = Date.now()
    let refusedAtFirst: unknown
    for (;;) {
      try {
        const res = await ddb.send(
          new RestoreTableToPointInTimeCommand({
            SourceTableName: source,
            TargetTableName: atNotedName,
            RestoreDateTime: noted,
          }),
        )
        return { accepted: res.TableDescription, refusedAtFirst }
      } catch (e) {
        const tooRecent = e instanceof DynamoDBServiceException && e.name === 'InvalidRestoreTimeException'
        if (!tooRecent || Date.now() - start >= TOO_RECENT_MS) throw e
        refusedAtFirst ??= e
        await new Promise((r) => setTimeout(r, 10_000))
      }
    }
  })

  // Both restores are started before either is waited for, so they run side
  // by side. A failure to start one is left for its own tests to report.
  const bothStarted = once(async () => {
    await earliestStarted().catch(() => {})
    await notedStarted().catch(() => {})
  })

  /** The items a restored table holds once it is ACTIVE, in key order. */
  const itemsRestored = (target: string, started: () => Promise<unknown>) =>
    once(async () => {
      await bothStarted()
      await started()
      // The ceiling expiring is a failed observation, and waitUntilActive types it as one.
      await waitUntilActive(target, RESTORE_CEILING_MS)
      const scan = await ddb.send(new ScanCommand({ TableName: target, ConsistentRead: true }))
      return [...(scan.Items ?? [])].sort((x, y) => (x.pk?.S ?? '').localeCompare(y.pk?.S ?? ''))
    })
  const itemsAtNoted = itemsRestored(atNotedName, notedStarted)
  const itemsAtEarliest = itemsRestored(atEarliestName, earliestStarted)

  // Straight after enabling, the window is a single second: the one PITR was
  // enabled in. The second either side allows for the clocks of the hosts that
  // answered differing by a fraction.
  it('both ends of the restorable window report the second PITR was enabled, straight after enabling', async ({ skip }) => {
    if (!supported) return skip()
    const { earliest, latest } = await rounds()
    expect(earliest.getTime() % 1000).toBe(0)
    expect(latest).toEqual(earliest)
    expect(earliest.getTime()).toBeGreaterThanOrEqual(beforeEnabling - 1000)
    expect(earliest.getTime()).toBeLessThanOrEqual(afterEnabling + 1000)
  }, roundsTimeout)

  it('a RestoreDateTime one second before EarliestRestorableDateTime throws InvalidRestoreTimeException', async ({ skip }) => {
    if (!supported) return skip()
    const { earliest } = await rounds()
    const tooEarly = new Date(earliest.getTime() - 1000)
    await expectDynamoError(
      () =>
        ddb.send(
          new RestoreTableToPointInTimeCommand({
            SourceTableName: source,
            TargetTableName: refused,
            RestoreDateTime: tooEarly,
          }),
        ),
      'InvalidRestoreTimeException',
      outsideWindow(source, quoted(tooEarly), quoted(earliest)),
    )
  }, roundsTimeout)

  // A fraction of a second is not rounded up to the earliest restorable time,
  // and the refusal quotes the requested time with its milliseconds.
  it('a RestoreDateTime half a second before EarliestRestorableDateTime throws InvalidRestoreTimeException', async ({ skip }) => {
    if (!supported) return skip()
    const { earliest } = await rounds()
    const tooEarly = new Date(earliest.getTime() - 500)
    await expectDynamoError(
      () =>
        ddb.send(
          new RestoreTableToPointInTimeCommand({
            SourceTableName: source,
            TargetTableName: refused,
            RestoreDateTime: tooEarly,
          }),
        ),
      'InvalidRestoreTimeException',
      outsideWindow(source, quoted(tooEarly), quoted(earliest)),
    )
  }, roundsTimeout)

  // The times a restore accepts end at the present: a minute ahead of the
  // target's clock is refused like any other time outside the window.
  it('a RestoreDateTime a minute in the future throws InvalidRestoreTimeException', async ({ skip }) => {
    if (!supported) return skip()
    await rounds()
    const ahead = new Date((await serverTime(source)) + 60_000)
    await expectDynamoError(
      () =>
        ddb.send(
          new RestoreTableToPointInTimeCommand({
            SourceTableName: source,
            TargetTableName: refused,
            RestoreDateTime: ahead,
          }),
        ),
      'InvalidRestoreTimeException',
      outsideWindow(source, quoted(ahead)),
    )
  }, roundsTimeout)

  it('a RestoreDateTime outside the window is refused before the target table name is checked', async ({ skip }) => {
    if (!supported) return skip()
    await rounds()
    await expectDynamoError(
      () =>
        ddb.send(
          new RestoreTableToPointInTimeCommand({
            SourceTableName: source,
            TargetTableName: source,
            RestoreDateTime: new Date('2100-01-01T00:00:00Z'),
          }),
        ),
      'InvalidRestoreTimeException',
      outsideWindow(source, '2100-01-01T00:00:00Z'),
    )
  }, roundsTimeout)

  // The target name is checked after the time, so this answer says the time
  // was allowed. The noted time is only seconds old: a moment in the past can
  // be restored to as soon as it has passed.
  it('a RestoreDateTime inside the window to the name of an existing table throws TableAlreadyExistsException', async ({ skip }) => {
    if (!supported) return skip()
    const { earliest, noted } = await rounds()
    for (const RestoreDateTime of [earliest, noted]) {
      await expectDynamoError(
        () =>
          ddb.send(
            new RestoreTableToPointInTimeCommand({
              SourceTableName: source,
              TargetTableName: source,
              RestoreDateTime,
            }),
          ),
        'TableAlreadyExistsException',
        `Table already exists: ${source}`,
      )
    }
  }, roundsTimeout)

  it('a restore to a time between two rounds of writes is accepted and reports that time', async ({ skip }) => {
    if (!supported) return skip()
    const { noted } = await rounds()
    await bothStarted()
    const { accepted, refusedAtFirst } = await notedStarted()
    expect(refusedAtFirst).toBeUndefined()
    expect(accepted?.TableName).toBe(atNotedName)
    expect(accepted?.RestoreSummary?.RestoreInProgress).toBe(true)
    expect(accepted?.RestoreSummary?.RestoreDateTime).toEqual(noted)
  }, timeout)

  it('a restore to a time between two rounds of writes holds the items as they were at that time', async ({ skip }) => {
    if (!supported) return skip()
    expect(await itemsAtNoted()).toEqual(atNotedTime)
  }, timeout)

  it('a restore to EarliestRestorableDateTime is accepted and reports that time', async ({ skip }) => {
    if (!supported) return skip()
    const { earliest } = await rounds()
    await bothStarted()
    const accepted = (await earliestStarted()).TableDescription
    expect(accepted?.TableName).toBe(atEarliestName)
    expect(accepted?.RestoreSummary?.RestoreInProgress).toBe(true)
    expect(accepted?.RestoreSummary?.RestoreDateTime).toEqual(earliest)
  }, timeout)

  // ported from aws-emulator-evaluation-suite: dynamodb/restore-to-earliest-restorable-time-excludes-later-writes
  it('a restore to EarliestRestorableDateTime holds the items as they were when PITR was enabled', async ({ skip }) => {
    if (!supported) return skip()
    expect(await itemsAtEarliest()).toEqual(whenEnabled)
  }, timeout)
})
