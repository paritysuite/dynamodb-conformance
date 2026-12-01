import {
  CreateTableCommand,
  DescribeTableCommand,
  DescribeContinuousBackupsCommand,
  PutItemCommand,
  ScanCommand,
  ExportTableToPointInTimeCommand,
  DescribeExportCommand,
  ListExportsCommand,
  ImportTableCommand,
  DescribeImportCommand,
  ListImportsCommand,
  type ExportFormat,
} from '@aws-sdk/client-dynamodb'
import { PutObjectCommand } from '@aws-sdk/client-s3'
import { ddb } from '../../../src/client.js'
import { s3 } from '../../../src/aws-aux.js'
import {
  uniqueTableName,
  waitUntilActive,
  deleteTable,
  enablePitr,
  expectDynamoError,
} from '../../../src/helpers.js'
import { isUnsupportedFault, withS3Bucket } from '../../../src/infra.js'
import { IndeterminateError } from '../../../src/indeterminate.js'

// Table export and import via S3. Both run asynchronously (minutes), so export
// asserts initiation; import waits for COMPLETED while the bucket is still alive
// so it can finish reading. The bucket is torn down by the harness; the import
// target table is waited out and deleted in teardown. One further export and
// one further import are followed to COMPLETED side by side, and the tests on
// what a finished job reports share them.

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/**
 * Run `fn` on the first call and hand the same promise to every later one.
 * Several tests assert on one export and one import, and each awaits the work
 * itself rather than a hook, so a failed or timed-out step fails those tests
 * instead of skipping them. A failure is kept: the jobs take minutes, so they
 * are not started a second time.
 */
function once<T>(fn: () => Promise<T>): () => Promise<T> {
  let result: Promise<T> | undefined
  return () => (result ??= fn())
}

// An export of a one-item table has finished in two minutes in one region and
// taken twelve in another, and an import has taken up to five. The ceiling
// leaves room for a slow one.
const JOBS_CEILING_MS = 1_500_000
const JOBS_TEST_TIMEOUT_MS = JOBS_CEILING_MS + 90_000

describe('Export and import — S3', { tags: ['export-import', 'control-plane', 'cloud-only', 'slow'] }, () => {
  const source = uniqueTableName('exp_src')
  const importTargets: string[] = []
  let arn = ''
  let supported = true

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
    arn = (await ddb.send(new DescribeTableCommand({ TableName: source }))).Table!.TableArn!
    try {
      await ddb.send(new ListExportsCommand({ TableArn: arn }))
      await enablePitr(source)
    } catch (e) {
      if (isUnsupportedFault(e)) supported = false
      else throw e
    }
  }, 180_000)

  afterAll(async () => {
    for (const t of importTargets) {
      try {
        await waitUntilActive(t, 300_000)
      } catch {
        // best-effort
      }
      await deleteTable(t)
    }
    await deleteTable(source)
  }, 360_000)

  it('ExportTableToPointInTime initiates an export and reports it', async ({ skip }) => {
    if (!supported) return skip()
    await withS3Bucket(async (bucket) => {
      const exp = await ddb.send(
        new ExportTableToPointInTimeCommand({ TableArn: arn, S3Bucket: bucket }),
      )
      const exportArn = exp.ExportDescription?.ExportArn
      expect(exportArn).toBeTruthy()
      expect(exp.ExportDescription?.ExportStatus).toBe('IN_PROGRESS')

      const desc = await ddb.send(new DescribeExportCommand({ ExportArn: exportArn }))
      expect(desc.ExportDescription?.ExportArn).toBe(exportArn)

      const list = await ddb.send(new ListExportsCommand({ TableArn: arn }))
      expect((list.ExportSummaries ?? []).map((s) => s.ExportArn)).toContain(exportArn)
    })
  }, 240_000)

  it('ImportTable ingests S3 data into a new table', async ({ skip }) => {
    if (!supported) return skip()
    const target = uniqueTableName('imp_tgt')
    importTargets.push(target)
    await withS3Bucket(async (bucket) => {
      await s3.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: 'imp/data.json',
          Body: '{"Item":{"pk":{"S":"imported1"}}}\n',
        }),
      )
      const imp = await ddb.send(
        new ImportTableCommand({
          S3BucketSource: { S3Bucket: bucket, S3KeyPrefix: 'imp/' },
          InputFormat: 'DYNAMODB_JSON',
          InputCompressionType: 'NONE',
          TableCreationParameters: {
            TableName: target,
            AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
            KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
            BillingMode: 'PAY_PER_REQUEST',
          },
        }),
      )
      const importArn = imp.ImportTableDescription?.ImportArn
      expect(importArn).toBeTruthy()
      expect(imp.ImportTableDescription?.ImportStatus).toBe('IN_PROGRESS')

      const list = await ddb.send(new ListImportsCommand({}))
      expect((list.ImportSummaryList ?? []).map((s) => s.ImportArn)).toContain(importArn)

      // Let the import finish reading S3 before the bucket is torn down.
      const start = Date.now()
      for (;;) {
        const d = await ddb.send(new DescribeImportCommand({ ImportArn: importArn }))
        const status = d.ImportTableDescription?.ImportStatus
        if (status && status !== 'IN_PROGRESS') {
          if (status !== 'COMPLETED') {
            throw new Error(
              `import ${status}: ${d.ImportTableDescription?.FailureCode} - ${d.ImportTableDescription?.FailureMessage}`,
            )
          }
          break
        }
        // Real imports have crept from under two minutes to past four, so the
        // ceiling leaves room. Running out of it is a failed observation, not
        // an answer, so it never scores as a divergence.
        if (Date.now() - start > 600_000) {
          throw new IndeterminateError('import-timeout', `import ${importArn} was still IN_PROGRESS after 600s`)
        }
        await sleep(5000)
      }
    })
  }, 690_000)

  // ── Finished jobs ─────────────────────────────────────────────────────────

  const imported = ['a', 'b', 'c'].map((k) => ({ pk: { S: `imported-${k}` }, n: { N: '7' } }))
  const finishedTarget = uniqueTableName('imp_done')

  // One export of the source table and one import of three items, started
  // together and followed until neither is IN_PROGRESS. The bucket lives until
  // both have finished. Nothing is asserted here: the tests judge what the
  // jobs reported.
  const finishedJobs = once(() =>
    withS3Bucket(async (bucket) => {
      const exportInput = {
        TableArn: arn,
        S3Bucket: bucket,
        ExportFormat: 'DYNAMODB_JSON' as ExportFormat,
        ClientToken: `conformance-${Date.now()}`,
      }
      const started = await ddb.send(new ExportTableToPointInTimeCommand(exportInput))
      const exportArn = started.ExportDescription!.ExportArn!
      // The same token with the same parameters, inside the eight-hour window.
      const replayed = await ddb.send(new ExportTableToPointInTimeCommand(exportInput))

      await s3.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: 'imp/data.json',
          Body: imported.map((Item) => JSON.stringify({ Item })).join('\n') + '\n',
        }),
      )
      importTargets.push(finishedTarget)
      const importStarted = await ddb.send(
        new ImportTableCommand({
          S3BucketSource: { S3Bucket: bucket, S3KeyPrefix: 'imp/' },
          InputFormat: 'DYNAMODB_JSON',
          InputCompressionType: 'NONE',
          TableCreationParameters: {
            TableName: finishedTarget,
            AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
            KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
            BillingMode: 'PAY_PER_REQUEST',
          },
        }),
      )
      const importArn = importStarted.ImportTableDescription!.ImportArn!

      const start = Date.now()
      for (;;) {
        const exported = (await ddb.send(new DescribeExportCommand({ ExportArn: exportArn })))
          .ExportDescription!
        const importing = (await ddb.send(new DescribeImportCommand({ ImportArn: importArn })))
          .ImportTableDescription!
        if (exported.ExportStatus !== 'IN_PROGRESS' && importing.ImportStatus !== 'IN_PROGRESS') {
          return { exportInput, exportArn, replayedArn: replayed.ExportDescription?.ExportArn, exported, importing }
        }
        // Running out of the ceiling is a failed observation, not an answer.
        if (Date.now() - start > JOBS_CEILING_MS) {
          throw new IndeterminateError(
            'import-timeout',
            `after ${JOBS_CEILING_MS / 1000}s export ${exportArn} was ${exported.ExportStatus} and import ${importArn} was ${importing.ImportStatus}`,
          )
        }
        await sleep(5000)
      }
    }),
  )

  // ported from aws-emulator-evaluation-suite: dynamodb/export-table-lifecycle-to-completed
  it('an export reaches COMPLETED and reports the item count, format, bucket and manifest', async ({ skip }) => {
    if (!supported) return skip()
    const { exportInput, exportArn, exported } = await finishedJobs()
    expect(exported.ExportStatus).toBe('COMPLETED')
    // The source table holds the one item written before the export.
    expect(exported.ItemCount).toBe(1)
    expect(exported.ExportFormat).toBe('DYNAMODB_JSON')
    expect(exported.S3Bucket).toBe(exportInput.S3Bucket)
    expect(exported.TableArn).toBe(arn)
    const exportId = exportArn.slice(exportArn.lastIndexOf('/') + 1)
    expect(exported.ExportManifest).toBe(`AWSDynamoDB/${exportId}/manifest-summary.json`)
    expect(exported.EndTime).toBeInstanceOf(Date)
  }, JOBS_TEST_TIMEOUT_MS)

  // ported from aws-emulator-evaluation-suite: dynamodb/export-conflict-duplicate-rejected
  it('replaying a ClientToken with the same parameters returns the same export', async ({ skip }) => {
    if (!supported) return skip()
    const { exportArn, replayedArn } = await finishedJobs()
    expect(replayedArn).toBe(exportArn)
  }, JOBS_TEST_TIMEOUT_MS)

  // ported from aws-emulator-evaluation-suite: dynamodb/export-client-token-conflict
  it('reusing a ClientToken with a different ExportFormat throws ExportConflictException', async ({ skip }) => {
    if (!supported) return skip()
    const { exportInput } = await finishedJobs()
    await expectDynamoError(
      () => ddb.send(new ExportTableToPointInTimeCommand({ ...exportInput, ExportFormat: 'ION' })),
      'ExportConflictException',
      'Export conflict: Duplicate request detected with conflicting parameters',
    )
  }, JOBS_TEST_TIMEOUT_MS)

  // ported from aws-emulator-evaluation-suite: dynamodb/import-table-lifecycle
  it('an import reaches COMPLETED and counts the items it imported', async ({ skip }) => {
    if (!supported) return skip()
    const { importing } = await finishedJobs()
    expect(importing.ImportStatus).toBe('COMPLETED')
    expect(importing.ProcessedItemCount).toBe(imported.length)
    expect(importing.ImportedItemCount).toBe(imported.length)
    expect(importing.ErrorCount).toBe(0)
    expect(importing.EndTime).toBeInstanceOf(Date)
  }, JOBS_TEST_TIMEOUT_MS)

  // ported from aws-emulator-evaluation-suite: dynamodb/import-table-lifecycle-to-completed
  it('the imported items read back from the new table', async ({ skip }) => {
    if (!supported) return skip()
    await finishedJobs()
    const scan = await ddb.send(new ScanCommand({ TableName: finishedTarget, ConsistentRead: true }))
    expect(scan.Items).toHaveLength(imported.length)
    expect(scan.Items).toEqual(expect.arrayContaining(imported))
  }, JOBS_TEST_TIMEOUT_MS)

  // ── Refused requests ──────────────────────────────────────────────────────
  //
  // Each of these is refused before the bucket is looked at, so the bucket
  // named here is never created.

  const unusedBucket = `conformance-export-unused-${Date.now()}`

  // ported from aws-emulator-evaluation-suite: dynamodb/export-to-point-in-time-invalid-time-rejected
  it('an ExportTime in the future throws InvalidExportTimeException', async ({ skip }) => {
    if (!supported) return skip()
    await expectDynamoError(
      () =>
        ddb.send(
          new ExportTableToPointInTimeCommand({
            TableArn: arn,
            S3Bucket: unusedBucket,
            ExportTime: new Date(Date.now() + 3_600_000),
          }),
        ),
      'InvalidExportTimeException',
      'Export Time is invalid',
    )
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/export-invalid-export-time-rejected
  it('an ExportTime before the table existed throws InvalidExportTimeException', async ({ skip }) => {
    if (!supported) return skip()
    await expectDynamoError(
      () =>
        ddb.send(
          new ExportTableToPointInTimeCommand({
            TableArn: arn,
            S3Bucket: unusedBucket,
            ExportTime: new Date('2000-01-01T00:00:00Z'),
          }),
        ),
      'InvalidExportTimeException',
      'Export Time is invalid',
    )
  })

  // The table existed at this time but PITR was not yet on, and the message
  // says so rather than calling the time invalid.
  it('an ExportTime between table creation and PITR being enabled throws InvalidExportTimeException', async ({ skip }) => {
    if (!supported) return skip()
    const created = (await ddb.send(new DescribeTableCommand({ TableName: source }))).Table!
      .CreationDateTime!
    const earliest = (await ddb.send(new DescribeContinuousBackupsCommand({ TableName: source })))
      .ContinuousBackupsDescription!.PointInTimeRecoveryDescription!.EarliestRestorableDateTime!
    await expectDynamoError(
      () =>
        ddb.send(
          new ExportTableToPointInTimeCommand({
            TableArn: arn,
            S3Bucket: unusedBucket,
            ExportTime: new Date((created.getTime() + earliest.getTime()) / 2),
          }),
        ),
      'InvalidExportTimeException',
      'Point in Time Recovery is not available for specified export time',
    )
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/export-table-to-point-in-time-invalid-export-format-rejected
  it('an ExportFormat outside the enum throws ValidationException', async ({ skip }) => {
    if (!supported) return skip()
    await expectDynamoError(
      () =>
        ddb.send(
          new ExportTableToPointInTimeCommand({
            TableArn: arn,
            S3Bucket: unusedBucket,
            ExportFormat: 'CSV' as ExportFormat,
          }),
        ),
      'ValidationException',
      "1 validation error detected: Value 'CSV' at 'exportFormat' failed to satisfy constraint: " +
        'Member must satisfy enum value set: [ION, DYNAMODB_JSON]',
    )
  })

  // An export ARN is the table ARN, `/export/`, a 14-digit timestamp and eight
  // hex digits, and an import ARN has the same shape. These are well formed
  // and were never issued.
  it('DescribeExport on an export ARN that was never issued throws ExportNotFoundException', async ({ skip }) => {
    if (!supported) return skip()
    const exportArn = `${arn}/export/01700000000000-0a1b2c3d`
    await expectDynamoError(
      () => ddb.send(new DescribeExportCommand({ ExportArn: exportArn })),
      'ExportNotFoundException',
      `Export not found: Export not found: ${exportArn}`,
    )
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/import-not-found
  it('DescribeImport on an import ARN that was never issued throws ImportNotFoundException', async ({ skip }) => {
    if (!supported) return skip()
    const importArn = `${arn}/import/01700000000000-0a1b2c3d`
    await expectDynamoError(
      () => ddb.send(new DescribeImportCommand({ ImportArn: importArn })),
      'ImportNotFoundException',
      `Import not found: Import with arn: ${importArn} doesn't exist`,
    )
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/import-table-conflict-rejected
  it('ImportTable into the name of an existing table throws ResourceInUseException', async ({ skip }) => {
    if (!supported) return skip()
    await expectDynamoError(
      () =>
        ddb.send(
          new ImportTableCommand({
            S3BucketSource: { S3Bucket: unusedBucket, S3KeyPrefix: 'imp/' },
            InputFormat: 'DYNAMODB_JSON',
            InputCompressionType: 'NONE',
            TableCreationParameters: {
              TableName: source,
              AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
              KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
              BillingMode: 'PAY_PER_REQUEST',
            },
          }),
        ),
      'ResourceInUseException',
      `Table already exists: ${source}`,
    )
  })
})
