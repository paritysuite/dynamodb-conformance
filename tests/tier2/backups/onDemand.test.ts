import {
  CreateTableCommand,
  DescribeTableCommand,
  PutItemCommand,
  ScanCommand,
  CreateBackupCommand,
  DescribeBackupCommand,
  ListBackupsCommand,
  DeleteBackupCommand,
  RestoreTableFromBackupCommand,
  UpdateTimeToLiveCommand,
  DescribeTimeToLiveCommand,
  ListTagsOfResourceCommand,
  DynamoDBServiceException,
} from '@aws-sdk/client-dynamodb'
import { ddb } from '../../../src/client.js'
import {
  uniqueTableName,
  waitUntilActive,
  deleteTable,
  retryWhileBackupsEnabling,
  expectDynamoError,
  absentTableName,
} from '../../../src/helpers.js'
import { isUnsupportedFault } from '../../../src/infra.js'

// On-demand backup lifecycle and restore-from-backup. Backups outlive their
// source table, so each backup is deleted explicitly in teardown.

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/**
 * Run `fn` on the first call and hand the same promise to every later one.
 * Several tests assert on one backup or one restore, and each awaits the work
 * itself rather than a hook, so a failed or timed-out step fails those tests
 * instead of skipping them. A failure is kept: a restore takes minutes, so it
 * is not attempted a second time.
 */
function once<T>(fn: () => Promise<T>): () => Promise<T> {
  let result: Promise<T> | undefined
  return () => (result ??= fn())
}

// A restore of a small table has taken from four minutes to fourteen; the
// ceiling leaves room for a slower one.
const RESTORE_CEILING_MS = 1_500_000

describe('On-demand backups — lifecycle and restore', { tags: ['backups', 'control-plane', 'cloud-only', 'slow'] }, () => {
  const source = uniqueTableName('bk_src')
  const backups: string[] = []
  const tables: string[] = [source]
  let supported = true

  async function waitForBackupAvailable(arn: string, timeoutMs = 60_000): Promise<void> {
    const start = Date.now()
    for (;;) {
      const d = await ddb.send(new DescribeBackupCommand({ BackupArn: arn }))
      if (d.BackupDescription?.BackupDetails?.BackupStatus === 'AVAILABLE') return
      if (Date.now() - start >= timeoutMs) throw new Error('backup not AVAILABLE in time')
      await sleep(2000)
    }
  }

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
    await ddb.send(new PutItemCommand({ TableName: source, Item: { pk: { S: 'a' } } }))
    try {
      await ddb.send(new ListBackupsCommand({ TableName: source }))
    } catch (e) {
      if (isUnsupportedFault(e)) supported = false
      else throw e
    }
  }, 120_000)

  afterAll(async () => {
    // A restored table may still be CREATING (restore is slow) and cannot be
    // deleted until it settles, so wait it out before deleting.
    for (const t of tables) {
      try {
        await waitUntilActive(t, 540_000)
      } catch {
        // fall through to best-effort delete
      }
      await deleteTable(t)
    }
    // Backups go last: DeleteBackup is refused with BackupInUseException while
    // a restore from the backup is still running, and a backup left behind
    // outlives every table.
    for (const arn of backups) {
      await ddb.send(new DeleteBackupCommand({ BackupArn: arn })).catch(() => {})
    }
  }, 600_000)

  it('CreateBackup → DescribeBackup → ListBackups → DeleteBackup', async ({ skip }) => {
    if (!supported) return skip()
    const created = await retryWhileBackupsEnabling(() =>
      ddb.send(new CreateBackupCommand({ TableName: source, BackupName: 'conformance_backup' })),
    )
    const arn = created.BackupDetails!.BackupArn!
    expect(arn).toBeTruthy()
    backups.push(arn)

    await waitForBackupAvailable(arn)
    const desc = await ddb.send(new DescribeBackupCommand({ BackupArn: arn }))
    expect(desc.BackupDescription?.BackupDetails?.BackupStatus).toBe('AVAILABLE')

    const list = await ddb.send(new ListBackupsCommand({ TableName: source }))
    expect((list.BackupSummaries ?? []).map((b) => b.BackupArn)).toContain(arn)

    const del = await ddb.send(new DeleteBackupCommand({ BackupArn: arn }))
    expect(del.BackupDescription?.BackupDetails?.BackupArn).toBe(arn)
    backups.splice(backups.indexOf(arn), 1)
  }, 120_000)

  it('RestoreTableFromBackup initiates a restore into a new table', async ({ skip }) => {
    if (!supported) return skip()
    const created = await retryWhileBackupsEnabling(() =>
      ddb.send(new CreateBackupCommand({ TableName: source, BackupName: 'conformance_restore_src' })),
    )
    const arn = created.BackupDetails!.BackupArn!
    backups.push(arn)
    await waitForBackupAvailable(arn)

    const target = uniqueTableName('bk_restored')
    tables.push(target)
    // Restore is slow (minutes to ACTIVE), so assert the API accepts it and
    // reports the restore in progress; teardown waits it out before deleting.
    const res = await ddb.send(
      new RestoreTableFromBackupCommand({ TargetTableName: target, BackupArn: arn }),
    )
    expect(res.TableDescription?.TableName).toBe(target)
    expect(res.TableDescription?.RestoreSummary?.SourceBackupArn).toBe(arn)
    expect(res.TableDescription?.RestoreSummary?.RestoreInProgress).toBe(true)
  }, 120_000)

  it('DescribeBackup on a deleted backup throws BackupNotFoundException', async ({ skip }) => {
    if (!supported) return skip()
    const created = await retryWhileBackupsEnabling(() =>
      ddb.send(new CreateBackupCommand({ TableName: source, BackupName: 'conformance_gone' })),
    )
    const arn = created.BackupDetails!.BackupArn!
    await waitForBackupAvailable(arn)
    await ddb.send(new DeleteBackupCommand({ BackupArn: arn }))
    try {
      await ddb.send(new DescribeBackupCommand({ BackupArn: arn }))
      expect.unreachable('backup should be gone')
    } catch (e: unknown) {
      expect((e as DynamoDBServiceException).name).toBe('BackupNotFoundException')
    }
  }, 120_000)

  // ── A deleted backup ──────────────────────────────────────────────────────
  //
  // One backup, created, described, deleted and listed once; the tests below
  // each assert on a part of what those calls returned.

  const deletedBackup = once(async () => {
    const created = await retryWhileBackupsEnabling(() =>
      ddb.send(new CreateBackupCommand({ TableName: source, BackupName: 'conformance_deleted' })),
    )
    const arn = created.BackupDetails!.BackupArn!
    backups.push(arn)
    await waitForBackupAvailable(arn)
    const described = await ddb.send(new DescribeBackupCommand({ BackupArn: arn }))
    const deleted = await ddb.send(new DeleteBackupCommand({ BackupArn: arn }))
    const listed = await ddb.send(new ListBackupsCommand({ TableName: source }))
    return { arn, described, deleted, listed }
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/backup-lifecycle-create-describe-delete-404
  it('DescribeBackup reports the name, the USER type and the source table', async ({ skip }) => {
    if (!supported) return skip()
    const { arn, described } = await deletedBackup()
    const details = described.BackupDescription?.BackupDetails
    expect(details?.BackupArn).toBe(arn)
    expect(details?.BackupName).toBe('conformance_deleted')
    expect(details?.BackupType).toBe('USER')
    expect(details?.BackupCreationDateTime).toBeInstanceOf(Date)
    const from = described.BackupDescription?.SourceTableDetails
    expect(from?.TableName).toBe(source)
    expect(from?.KeySchema).toEqual([{ AttributeName: 'pk', KeyType: 'HASH' }])
    expect(from?.BillingMode).toBe('PAY_PER_REQUEST')
  }, 120_000)

  // ported from aws-emulator-evaluation-suite: dynamodb/backup-create-describe-list-delete-404
  it('DeleteBackup returns the backup with status DELETED', async ({ skip }) => {
    if (!supported) return skip()
    const { arn, deleted } = await deletedBackup()
    const details = deleted.BackupDescription?.BackupDetails
    expect(details?.BackupArn).toBe(arn)
    expect(details?.BackupName).toBe('conformance_deleted')
    expect(details?.BackupStatus).toBe('DELETED')
  }, 120_000)

  // ported from aws-emulator-evaluation-suite: dynamodb/list-backups-reflects-lifecycle
  it('ListBackups no longer lists a deleted backup', async ({ skip }) => {
    if (!supported) return skip()
    const { arn, listed } = await deletedBackup()
    expect((listed.BackupSummaries ?? []).map((b) => b.BackupArn)).not.toContain(arn)
  }, 120_000)

  // ported from aws-emulator-evaluation-suite: dynamodb/delete-backup-not-found-rejected
  it('a second DeleteBackup throws BackupNotFoundException', async ({ skip }) => {
    if (!supported) return skip()
    const { arn } = await deletedBackup()
    await expectDynamoError(
      () => ddb.send(new DeleteBackupCommand({ BackupArn: arn })),
      'BackupNotFoundException',
      `Backup not found: ${arn}`,
    )
  }, 120_000)

  it('DescribeBackup on a deleted backup names the ARN in its message', async ({ skip }) => {
    if (!supported) return skip()
    const { arn } = await deletedBackup()
    await expectDynamoError(
      () => ddb.send(new DescribeBackupCommand({ BackupArn: arn })),
      'BackupNotFoundException',
      `Backup not found: ${arn}`,
    )
  }, 120_000)

  it('RestoreTableFromBackup from a deleted backup throws BackupNotFoundException', async ({ skip }) => {
    if (!supported) return skip()
    const { arn } = await deletedBackup()
    const target = uniqueTableName('bk_from_deleted')
    tables.push(target) // only exists if the restore is wrongly accepted
    await expectDynamoError(
      () => ddb.send(new RestoreTableFromBackupCommand({ TargetTableName: target, BackupArn: arn })),
      'BackupNotFoundException',
      `Backup not found: ${arn}`,
    )
  }, 120_000)

  // ── A backup that never existed ───────────────────────────────────────────

  // A backup ARN is the table ARN, `/backup/`, a 14-digit timestamp and eight
  // hex digits. This one is well formed and was never issued. It hangs off the
  // source table's own ARN so the caller is allowed to ask about it.
  async function neverIssuedBackupArn(): Promise<string> {
    const table = await ddb.send(new DescribeTableCommand({ TableName: source }))
    return `${table.Table!.TableArn}/backup/01700000000000-0a1b2c3d`
  }

  // ported from aws-emulator-evaluation-suite: dynamodb/describe-backup-not-found-rejected
  it('DescribeBackup on a backup ARN that was never issued throws BackupNotFoundException', async ({ skip }) => {
    if (!supported) return skip()
    const arn = await neverIssuedBackupArn()
    await expectDynamoError(
      () => ddb.send(new DescribeBackupCommand({ BackupArn: arn })),
      'BackupNotFoundException',
      `Backup not found: ${arn}`,
    )
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/backup-not-found
  it('DeleteBackup on a backup ARN that was never issued throws BackupNotFoundException', async ({ skip }) => {
    if (!supported) return skip()
    const arn = await neverIssuedBackupArn()
    await expectDynamoError(
      () => ddb.send(new DeleteBackupCommand({ BackupArn: arn })),
      'BackupNotFoundException',
      `Backup not found: ${arn}`,
    )
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/restore-from-backup-not-found-rejected
  it('RestoreTableFromBackup from a backup ARN that was never issued throws BackupNotFoundException', async ({ skip }) => {
    if (!supported) return skip()
    const arn = await neverIssuedBackupArn()
    const target = uniqueTableName('bk_from_nothing')
    tables.push(target) // only exists if the restore is wrongly accepted
    await expectDynamoError(
      () => ddb.send(new RestoreTableFromBackupCommand({ TargetTableName: target, BackupArn: arn })),
      'BackupNotFoundException',
      `Backup not found: ${arn}`,
    )
  })

  // ── A table that does not exist ───────────────────────────────────────────

  // ported from aws-emulator-evaluation-suite: dynamodb/create-backup-nonexistent-table
  it('CreateBackup on a table that does not exist throws TableNotFoundException', async ({ skip }) => {
    if (!supported) return skip()
    const absent = absentTableName('bk_absent')
    await expectDynamoError(
      () => ddb.send(new CreateBackupCommand({ TableName: absent, BackupName: 'conformance_absent' })),
      'TableNotFoundException',
      `Table not found: ${absent}`,
    )
  })

  it('ListBackups for a table that does not exist returns an empty list', async ({ skip }) => {
    if (!supported) return skip()
    const res = await ddb.send(new ListBackupsCommand({ TableName: absentTableName('bk_absent') }))
    expect(res.BackupSummaries).toEqual([])
  })

  // One restore, from a source that has a sort key, tags, a stream, TTL and
  // deletion protection. The restored table takes its key schema, billing mode
  // and items from the backup. Tags, the stream, TTL and deletion protection
  // are settings of the source table, not part of the backup, and the restored
  // table starts without them.
  describe('a table restored from a backup', () => {
    const richSource = uniqueTableName('bk_rich_src')
    const restoredName = uniqueTableName('bk_rich_restored')
    const backedUp = [1, 2, 3].map((n) => ({
      pk: { S: 'kept' },
      sk: { N: String(n) },
      data: { S: `value-${n}` },
    }))
    const timeout = RESTORE_CEILING_MS + 180_000

    const restoreStarted = once(async () => {
      tables.push(richSource)
      await ddb.send(
        new CreateTableCommand({
          TableName: richSource,
          AttributeDefinitions: [
            { AttributeName: 'pk', AttributeType: 'S' },
            { AttributeName: 'sk', AttributeType: 'N' },
          ],
          KeySchema: [
            { AttributeName: 'pk', KeyType: 'HASH' },
            { AttributeName: 'sk', KeyType: 'RANGE' },
          ],
          BillingMode: 'PAY_PER_REQUEST',
          StreamSpecification: { StreamEnabled: true, StreamViewType: 'NEW_AND_OLD_IMAGES' },
          Tags: [{ Key: 'purpose', Value: 'restore-source' }],
          DeletionProtectionEnabled: true,
        }),
      )
      await waitUntilActive(richSource)
      await ddb.send(
        new UpdateTimeToLiveCommand({
          TableName: richSource,
          TimeToLiveSpecification: { Enabled: true, AttributeName: 'expires' },
        }),
      )
      for (const Item of backedUp) {
        await ddb.send(new PutItemCommand({ TableName: richSource, Item }))
      }
      const created = await retryWhileBackupsEnabling(() =>
        ddb.send(new CreateBackupCommand({ TableName: richSource, BackupName: 'conformance_rich' })),
      )
      const backupArn = created.BackupDetails!.BackupArn!
      backups.push(backupArn)
      await waitForBackupAvailable(backupArn)
      // Written after the backup, so it must not appear in the restored table.
      await ddb.send(
        new PutItemCommand({
          TableName: richSource,
          Item: { pk: { S: 'late' }, sk: { N: '1' }, data: { S: 'after the backup' } },
        }),
      )
      const sourceArn = (await ddb.send(new DescribeTableCommand({ TableName: richSource }))).Table!
        .TableArn!
      tables.push(restoredName)
      await ddb.send(
        new RestoreTableFromBackupCommand({ TargetTableName: restoredName, BackupArn: backupArn }),
      )
      return { backupArn, sourceArn }
    })

    const restored = once(async () => {
      await restoreStarted()
      // The ceiling expiring is a failed observation, and waitUntilActive types it as one.
      await waitUntilActive(restoredName, RESTORE_CEILING_MS)
      return (await ddb.send(new DescribeTableCommand({ TableName: restoredName }))).Table!
    })

    // ported from aws-emulator-evaluation-suite: dynamodb/restore-table-target-name-conflict-rejected
    it('RestoreTableFromBackup to the name of an existing table throws TableAlreadyExistsException', async ({ skip }) => {
      if (!supported) return skip()
      const { backupArn } = await restoreStarted()
      await expectDynamoError(
        () => ddb.send(new RestoreTableFromBackupCommand({ TargetTableName: source, BackupArn: backupArn })),
        'TableAlreadyExistsException',
        `Table already exists: ${source}`,
      )
    }, timeout)

    it('a second restore to a table still being restored throws TableInUseException', async ({ skip }) => {
      if (!supported) return skip()
      const { backupArn } = await restoreStarted()
      await expectDynamoError(
        () =>
          ddb.send(new RestoreTableFromBackupCommand({ TargetTableName: restoredName, BackupArn: backupArn })),
        'TableInUseException',
        `Table: ${restoredName} is already being restored from backup: ${backupArn}`,
      )
    }, timeout)

    // ported from aws-emulator-evaluation-suite: dynamodb/delete-backup-in-use-during-restore-rejected
    it('DeleteBackup while a restore from the backup is running throws BackupInUseException', async ({ skip }) => {
      if (!supported) return skip()
      const { backupArn } = await restoreStarted()
      await expectDynamoError(
        () => ddb.send(new DeleteBackupCommand({ BackupArn: backupArn })),
        'BackupInUseException',
        `Backup is being used to restore table: ${backupArn}`,
      )
    }, timeout)

    // ported from aws-emulator-evaluation-suite: dynamodb/restore-table-from-backup-creates-active-table
    it('reaches ACTIVE with the key schema and billing mode of the source', async ({ skip }) => {
      if (!supported) return skip()
      const table = await restored()
      expect(table.TableStatus).toBe('ACTIVE')
      expect(table.KeySchema).toEqual([
        { AttributeName: 'pk', KeyType: 'HASH' },
        { AttributeName: 'sk', KeyType: 'RANGE' },
      ])
      // AttributeDefinitions come back in no fixed order.
      expect(table.AttributeDefinitions).toHaveLength(2)
      expect(table.AttributeDefinitions).toEqual(
        expect.arrayContaining([
          { AttributeName: 'pk', AttributeType: 'S' },
          { AttributeName: 'sk', AttributeType: 'N' },
        ]),
      )
      expect(table.BillingModeSummary?.BillingMode).toBe('PAY_PER_REQUEST')
    }, timeout)

    it('holds the items backed up, and none written after the backup', async ({ skip }) => {
      if (!supported) return skip()
      await restored()
      const scan = await ddb.send(new ScanCommand({ TableName: restoredName, ConsistentRead: true }))
      expect(scan.Items).toHaveLength(backedUp.length)
      expect(scan.Items).toEqual(expect.arrayContaining(backedUp))
    }, timeout)

    // ported from aws-emulator-evaluation-suite: dynamodb/restore-from-backup-drops-tags-stream-ttl-deletion-protection
    it('does not carry the tags of the source', async ({ skip }) => {
      if (!supported) return skip()
      const table = await restored()
      const { sourceArn } = await restoreStarted()
      const before = await ddb.send(new ListTagsOfResourceCommand({ ResourceArn: sourceArn }))
      expect(before.Tags).toEqual([{ Key: 'purpose', Value: 'restore-source' }])
      const after = await ddb.send(new ListTagsOfResourceCommand({ ResourceArn: table.TableArn }))
      expect(after.Tags ?? []).toEqual([])
    }, timeout)

    it('does not carry the stream of the source', async ({ skip }) => {
      if (!supported) return skip()
      const table = await restored()
      const from = (await ddb.send(new DescribeTableCommand({ TableName: richSource }))).Table!
      expect(from.StreamSpecification?.StreamEnabled).toBe(true)
      expect(table.StreamSpecification).toBeUndefined()
      expect(table.LatestStreamArn).toBeUndefined()
    }, timeout)

    it('does not carry the TTL setting of the source', async ({ skip }) => {
      if (!supported) return skip()
      await restored()
      const from = await ddb.send(new DescribeTimeToLiveCommand({ TableName: richSource }))
      expect(from.TimeToLiveDescription?.AttributeName).toBe('expires')
      const ttl = await ddb.send(new DescribeTimeToLiveCommand({ TableName: restoredName }))
      expect(ttl.TimeToLiveDescription?.TimeToLiveStatus).toBe('DISABLED')
      expect(ttl.TimeToLiveDescription?.AttributeName).toBeUndefined()
    }, timeout)

    it('does not carry the deletion protection of the source', async ({ skip }) => {
      if (!supported) return skip()
      const table = await restored()
      const from = (await ddb.send(new DescribeTableCommand({ TableName: richSource }))).Table!
      expect(from.DeletionProtectionEnabled).toBe(true)
      expect(table.DeletionProtectionEnabled).toBe(false)
    }, timeout)
  })
})
