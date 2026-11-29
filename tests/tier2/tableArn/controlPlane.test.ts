import {
  CreateTableCommand,
  DeleteTableCommand,
  DescribeTableCommand,
  DescribeTimeToLiveCommand,
  UpdateTableCommand,
  UpdateTimeToLiveCommand,
} from '@aws-sdk/client-dynamodb'
import { ddb } from '../../../src/client.js'
import { skipUnlessSupported } from '../../../src/infra.js'
import {
  absentTableName,
  declareTables,
  deleteTable,
  expectDynamoError,
  hashTableDef,
  uniqueTableName,
  waitUntilActive,
} from '../../../src/helpers.js'

declareTables(hashTableDef)

// The table operations take a table's ARN as TableName too. They answer with
// the bare name in TableName and the same ARN in TableArn, and they word a
// refused ARN differently from the item operations: the fault comes first and
// the ARN is quoted after it. Every ARN here is built from the one
// DescribeTable reports, so nothing depends on an account or a Region.
// Captured in eu-west-2 and us-west-2, 2026-11-29.

const NAME = hashTableDef.name

/** The ARN DescribeTable reports for a table addressed by name. */
async function arnOf(TableName: string): Promise<string> {
  const arn = (await ddb.send(new DescribeTableCommand({ TableName }))).Table?.TableArn
  if (!arn) throw new Error(`DescribeTable returned no TableArn for ${TableName}`)
  return arn
}

/** The ARN with one of its colon-separated segments replaced. A table ARN has six. */
const withSegment = (arn: string, index: number, value: string): string =>
  arn.split(':').map((s, i) => (i === index ? value : s)).join(':')

/** The same ARN naming a Region other than the table's own. */
const inAnotherRegion = (arn: string): string =>
  withSegment(arn, 3, arn.split(':')[3] === 'us-east-1' ? 'us-west-2' : 'us-east-1')

/** The ARN a table of this name has, or would have, beside the given one. */
const arnFor = (arn: string, tableName: string): string => withSegment(arn, 5, `table/${tableName}`)

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** A message ending in this text. The validation envelope in front of it floats. */
const ending = (text: string): RegExp => new RegExp(`${escapeRegExp(text)}$`)

const ARN_FORMAT =
  "failed to satisfy constraint: Valid ARN format is 'arn:<awsPartition>:<vendor>:<region>:<subscriber>:resourceType/resourceName', " +
  'where Resource name must have length less than or equal to 255, ' +
  'Resource name must have length greater than or equal to 3, ' +
  'Resource name must satisfy regular expression pattern: [a-zA-Z0-9_.-]+'

/** Create an on-demand table with a string hash key and wait for it. */
async function createSimpleTable(TableName: string): Promise<void> {
  await ddb.send(
    new CreateTableCommand({
      TableName,
      AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
      KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
      BillingMode: 'PAY_PER_REQUEST',
    }),
  )
  await waitUntilActive(TableName)
}

describe('Table ARN as TableName - DescribeTable', { tags: ['describe-table', 'control-plane'] }, () => {
  // ported from aws-emulator-evaluation-suite: dynamodb/table-arn-accepted-wherever-table-name-is
  it('describes the table by ARN, answering with the bare name and the same ARN', async () => {
    const arn = await arnOf(NAME)

    const res = await ddb.send(new DescribeTableCommand({ TableName: arn }))

    expect(res.Table?.TableName).toBe(NAME)
    expect(res.Table?.TableArn).toBe(arn)
    expect(res.Table?.TableStatus).toBe('ACTIVE')
  })

  it('names the missing table by its bare name when a well-formed ARN finds none', async () => {
    const absent = absentTableName('arn_absent_described')
    const arn = arnFor(await arnOf(NAME), absent)

    await expectDynamoError(
      () => ddb.send(new DescribeTableCommand({ TableName: arn })),
      'ResourceNotFoundException',
      new RegExp(`^Requested resource not found: Table: ${escapeRegExp(absent)} not found$`),
    )
  })

  it('refuses an ARN naming another Region or a resource type that is not a table', async () => {
    const arn = await arnOf(NAME)
    const elsewhere = inAnotherRegion(arn)
    const wrongType = withSegment(arn, 5, `dummy/${NAME}`)

    // The fault is named first and the whole ARN quoted after it.
    await expectDynamoError(
      () => ddb.send(new DescribeTableCommand({ TableName: elsewhere })),
      'ValidationException',
      ending(`Invalid AWS region in '${elsewhere}'`),
    )
    await expectDynamoError(
      () => ddb.send(new DescribeTableCommand({ TableName: wrongType })),
      'ValidationException',
      ending(`Invalid resource type in '${wrongType}'`),
    )
  })

  it('refuses an index ARN and a stream ARN as malformed table ARNs', async () => {
    const arn = await arnOf(NAME)

    for (const TableName of [`${arn}/index/gsi1`, `${arn}/stream/2026-01-01T00:00:00.000`]) {
      await expectDynamoError(
        () => ddb.send(new DescribeTableCommand({ TableName })),
        'ValidationException',
        ending(ARN_FORMAT),
      )
    }
  })
})

describe('Table ARN as TableName - CreateTable and DeleteTable', { tags: ['create-table', 'delete-table', 'control-plane'] }, () => {
  const tablesToCleanup: string[] = []

  afterAll(async () => {
    await Promise.all(tablesToCleanup.map(deleteTable))
  })

  it('CreateTable given an ARN creates the table the ARN names, and DeleteTable by ARN deletes it', async () => {
    const name = uniqueTableName('arn_create')
    tablesToCleanup.push(name)
    const arn = arnFor(await arnOf(NAME), name)

    const created = await ddb.send(
      new CreateTableCommand({
        TableName: arn,
        AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
        KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
        BillingMode: 'PAY_PER_REQUEST',
      }),
    )
    // The table takes the name inside the ARN, not the ARN as its name.
    expect(created.TableDescription?.TableName).toBe(name)
    expect(created.TableDescription?.TableArn).toBe(arn)
    await waitUntilActive(name)

    const deleted = await ddb.send(new DeleteTableCommand({ TableName: arn }))
    expect(deleted.TableDescription?.TableName).toBe(name)
    expect(deleted.TableDescription?.TableStatus).toBe('DELETING')
  })

  it('CreateTable refuses the ARN of a table that exists, and an ARN naming another Region', async () => {
    const arn = await arnOf(NAME)
    const elsewhere = arnFor(inAnotherRegion(arn), absentTableName('arn_absent_created'))
    const create = (TableName: string) => () =>
      ddb.send(
        new CreateTableCommand({
          TableName,
          AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
          KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
          BillingMode: 'PAY_PER_REQUEST',
        }),
      )

    await expectDynamoError(create(arn), 'ResourceInUseException', new RegExp(`^Table already exists: ${escapeRegExp(NAME)}$`))
    await expectDynamoError(create(elsewhere), 'ValidationException', ending(`Invalid AWS region in '${elsewhere}'`))
  })

  it('DeleteTable refuses an ARN for a table that does not exist, and one naming another Region', async () => {
    const arn = await arnOf(NAME)
    const absent = absentTableName('arn_absent_deleted')
    const elsewhere = arnFor(inAnotherRegion(arn), absent)

    await expectDynamoError(
      () => ddb.send(new DeleteTableCommand({ TableName: arnFor(arn, absent) })),
      'ResourceNotFoundException',
      new RegExp(`^Requested resource not found: Table: ${escapeRegExp(absent)} not found$`),
    )
    await expectDynamoError(
      () => ddb.send(new DeleteTableCommand({ TableName: elsewhere })),
      'ValidationException',
      ending(`Invalid AWS region in '${elsewhere}'`),
    )
  })
})

describe('Table ARN as TableName - UpdateTable', { tags: ['update-table', 'control-plane'] }, () => {
  const tablesToCleanup: string[] = []

  afterAll(async () => {
    await Promise.all(tablesToCleanup.map(deleteTable))
  })

  it('UpdateTable by ARN changes the table the name describes', async () => {
    const name = uniqueTableName('arn_update')
    tablesToCleanup.push(name)
    await createSimpleTable(name)
    const arn = await arnOf(name)

    const res = await ddb.send(new UpdateTableCommand({ TableName: arn, TableClass: 'STANDARD_INFREQUENT_ACCESS' }))
    expect(res.TableDescription?.TableName).toBe(name)
    expect(res.TableDescription?.TableArn).toBe(arn)

    await waitUntilActive(name)
    const desc = await ddb.send(new DescribeTableCommand({ TableName: name }))
    expect(desc.Table?.TableClassSummary?.TableClass).toBe('STANDARD_INFREQUENT_ACCESS')
  })

  it('UpdateTable refuses an ARN for a missing table, another Region or another resource type', async () => {
    const arn = await arnOf(NAME)
    const absent = absentTableName('arn_absent_updated')
    const elsewhere = inAnotherRegion(arn)
    const wrongType = withSegment(arn, 5, `dummy/${NAME}`)
    const update = (TableName: string) => () =>
      ddb.send(new UpdateTableCommand({ TableName, TableClass: 'STANDARD_INFREQUENT_ACCESS' }))

    await expectDynamoError(
      update(arnFor(arn, absent)),
      'ResourceNotFoundException',
      new RegExp(`^Requested resource not found: Table: ${escapeRegExp(absent)} not found$`),
    )
    await expectDynamoError(update(elsewhere), 'ValidationException', ending(`Invalid AWS region in '${elsewhere}'`))
    await expectDynamoError(update(wrongType), 'ValidationException', ending(`Invalid resource type in '${wrongType}'`))

    // The shared table was named by two of those ARNs and is unchanged.
    const desc = await ddb.send(new DescribeTableCommand({ TableName: NAME }))
    expect(desc.Table?.TableClassSummary?.TableClass ?? 'STANDARD').toBe('STANDARD')
  })
})

describe('Table ARN as TableName - time to live', { tags: ['ttl', 'control-plane'] }, () => {
  // A missing table is a rejection on an implementing target; read-only.
  skipUnlessSupported(() => ddb.send(new DescribeTimeToLiveCommand({ TableName: 'ttl-support-probe' })))

  const tablesToCleanup: string[] = []

  afterAll(async () => {
    await Promise.all(tablesToCleanup.map(deleteTable))
  })

  it('DescribeTimeToLive and UpdateTimeToLive take the ARN', async () => {
    const name = uniqueTableName('arn_ttl')
    tablesToCleanup.push(name)
    await createSimpleTable(name)
    const arn = await arnOf(name)

    const before = await ddb.send(new DescribeTimeToLiveCommand({ TableName: arn }))
    expect(before.TimeToLiveDescription?.TimeToLiveStatus).toBe('DISABLED')

    const res = await ddb.send(
      new UpdateTimeToLiveCommand({ TableName: arn, TimeToLiveSpecification: { Enabled: true, AttributeName: 'ttl' } }),
    )
    expect(res.TimeToLiveSpecification).toEqual({ Enabled: true, AttributeName: 'ttl' })

    // Set by ARN, read back by name.
    const after = await ddb.send(new DescribeTimeToLiveCommand({ TableName: name }))
    expect(['ENABLED', 'ENABLING']).toContain(after.TimeToLiveDescription?.TimeToLiveStatus)
    expect(after.TimeToLiveDescription?.AttributeName).toBe('ttl')
  })

  it('DescribeTimeToLive refuses an ARN for a missing table, another Region or an index', async () => {
    const arn = await arnOf(NAME)
    const absent = absentTableName('arn_absent_ttl')
    const elsewhere = inAnotherRegion(arn)
    const describeTtl = (TableName: string) => () => ddb.send(new DescribeTimeToLiveCommand({ TableName }))

    await expectDynamoError(
      describeTtl(arnFor(arn, absent)),
      'ResourceNotFoundException',
      new RegExp(`^Requested resource not found: Table: ${escapeRegExp(absent)} not found$`),
    )
    await expectDynamoError(describeTtl(elsewhere), 'ValidationException', ending(`Invalid AWS region in '${elsewhere}'`))
    await expectDynamoError(describeTtl(`${arn}/index/gsi1`), 'ValidationException', ending(ARN_FORMAT))
  })
})
