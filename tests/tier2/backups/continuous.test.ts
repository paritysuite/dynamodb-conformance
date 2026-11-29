import {
  CreateTableCommand,
  DescribeTableCommand,
  PutItemCommand,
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

  // The message quotes the requested time and both ends of the window. The
  // window ends are whole seconds, and they move, so only their shape is pinned.
  const outsideWindow = (requested: string) =>
    new RegExp(
      `^RestoreDateTime '${requested}' must be within EarliestRestorableDateTime ` +
        "'\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\dZ' and LatestRestorableDateTime " +
        `'\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\dZ' for table '${source}'$`,
    )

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
      outsideWindow('2000-01-01T00:00:00Z'),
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
      outsideWindow('2100-01-01T00:00:00Z'),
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
