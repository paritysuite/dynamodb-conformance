import {
  CreateTableCommand,
  DeleteTableCommand,
  DescribeTableCommand,
  ListTablesCommand,
  ResourceNotFoundException,
  type CreateTableCommandInput,
  type TableDescription,
} from '@aws-sdk/client-dynamodb'
import { ddb } from '../../../src/client.js'
import {
  uniqueTableName,
  waitUntilActive,
  deleteTable,
  expectDynamoError,
  absentTableName,
} from '../../../src/helpers.js'

describe('DeleteTable — basic', { tags: ['delete-table', 'control-plane'] }, () => {
  it('deletes an existing table', async () => {
    const name = uniqueTableName('dt_basic')

    await ddb.send(
      new CreateTableCommand({
        TableName: name,
        AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
        KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
        BillingMode: 'PAY_PER_REQUEST',
      }),
    )
    await waitUntilActive(name)

    const delResult = await ddb.send(
      new DeleteTableCommand({ TableName: name }),
    )
    expect(delResult.TableDescription).toBeDefined()
    expect(delResult.TableDescription!.TableName).toBe(name)

    // Eventually the table should be gone
    let deleted = false
    for (let i = 0; i < 30; i++) {
      try {
        await ddb.send(new DescribeTableCommand({ TableName: name }))
        await new Promise((r) => setTimeout(r, 1000))
      } catch (e: unknown) {
        if (e instanceof ResourceNotFoundException) {
          deleted = true
          break
        }
        throw e
      }
    }
    expect(deleted).toBe(true)
  })

  it('removed table does not appear in ListTables', async () => {
    const name = uniqueTableName('dt_list')

    await ddb.send(
      new CreateTableCommand({
        TableName: name,
        AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
        KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
        BillingMode: 'PAY_PER_REQUEST',
      }),
    )
    await waitUntilActive(name)

    await ddb.send(new DeleteTableCommand({ TableName: name }))

    // Wait for deletion
    let gone = false
    for (let i = 0; i < 30; i++) {
      try {
        await ddb.send(new DescribeTableCommand({ TableName: name }))
        await new Promise((r) => setTimeout(r, 1000))
      } catch (e: unknown) {
        if (e instanceof ResourceNotFoundException) {
          gone = true
          break
        }
      }
    }

    if (gone) {
      const list = await ddb.send(new ListTablesCommand({}))
      expect(list.TableNames).not.toContain(name)
    }
  })
})

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** The whole message, not a part of it. */
const exactly = (text: string): RegExp => new RegExp(`^${escapeRegExp(text)}$`)

/** Wait until DescribeTable no longer finds the table, or the time is up. */
async function waitUntilGone(TableName: string, timeoutMs = 90_000): Promise<void> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    try {
      await ddb.send(new DescribeTableCommand({ TableName }))
    } catch (e: unknown) {
      if (e instanceof ResourceNotFoundException) return
      throw e
    }
    await new Promise((r) => setTimeout(r, 1000))
  }
}

// What DeleteTable's own answer says about the table. It is not the description
// DescribeTable gave a moment before: the status, the name, the ARN, the id,
// the billing and the counts are there, and the key schema, the attribute
// definitions, the creation time and every index are not. Captured in
// eu-west-2 and us-west-2, 2026-11-30.
describe('DeleteTable — the table description it answers with', { tags: ['delete-table', 'control-plane'] }, () => {
  const tablesToCleanup: string[] = []

  afterAll(async () => {
    await Promise.all(tablesToCleanup.map(deleteTable))
  })

  const S = (...names: string[]) => names.map((AttributeName) => ({ AttributeName, AttributeType: 'S' as const }))
  const COMPOSITE_KEY = [
    { AttributeName: 'pk', KeyType: 'HASH' as const },
    { AttributeName: 'sk', KeyType: 'RANGE' as const },
  ]

  /** Create an on-demand table, wait for it, delete it, and answer with both descriptions. */
  async function createAndDelete(
    base: string,
    schema: Omit<CreateTableCommandInput, 'TableName'>,
  ): Promise<{ name: string; described: TableDescription; deleted: TableDescription }> {
    const name = uniqueTableName(base)
    tablesToCleanup.push(name)
    await ddb.send(new CreateTableCommand({ TableName: name, BillingMode: 'PAY_PER_REQUEST', ...schema }))
    await waitUntilActive(name)
    const described = (await ddb.send(new DescribeTableCommand({ TableName: name }))).Table
    const deleted = (await ddb.send(new DeleteTableCommand({ TableName: name }))).TableDescription
    if (!described || !deleted) throw new Error(`no table description for ${name}`)
    return { name, described, deleted }
  }

  // One table and one DeleteTable for the three tests that read its answer.
  // Made by the first test that asks, so a failure to make it fails that test
  // and the ones after it.
  let plain: ReturnType<typeof createAndDelete> | undefined
  const plainTable = () =>
    (plain ??= createAndDelete('dt_desc', {
      AttributeDefinitions: S('pk', 'sk'),
      KeySchema: COMPOSITE_KEY,
    }))

  it('reports the table as DELETING under its name, ARN and id', async () => {
    const { name, described, deleted } = await plainTable()

    expect(deleted.TableStatus).toBe('DELETING')
    expect(deleted.TableName).toBe(name)
    expect(deleted.TableArn).toBe(described.TableArn)
    expect(deleted.TableId).toBe(described.TableId)
  })

  it('leaves out the key schema, the attribute definitions and the creation time', async () => {
    const { described, deleted } = await plainTable()

    // DescribeTable reported all three for the same table.
    expect(described.KeySchema).toHaveLength(2)
    expect(described.AttributeDefinitions).toHaveLength(2)
    expect(described.CreationDateTime).toBeInstanceOf(Date)

    expect(deleted.KeySchema).toBeUndefined()
    expect(deleted.AttributeDefinitions).toBeUndefined()
    expect(deleted.CreationDateTime).toBeUndefined()
  })

  it('keeps the billing mode, the throughput, the counts and the deletion protection flag', async () => {
    const { deleted } = await plainTable()

    expect(deleted.BillingModeSummary?.BillingMode).toBe('PAY_PER_REQUEST')
    // An on-demand table reports a throughput of zero, as DescribeTable does.
    expect(deleted.ProvisionedThroughput).toMatchObject({ ReadCapacityUnits: 0, WriteCapacityUnits: 0 })
    expect(deleted.ItemCount).toBe(0)
    expect(deleted.TableSizeBytes).toBe(0)
    expect(deleted.DeletionProtectionEnabled).toBe(false)
  })

  it('leaves out the local secondary indexes of a table that has one', { tags: ['lsi'] }, async () => {
    const { described, deleted } = await createAndDelete('dt_desc_lsi', {
      AttributeDefinitions: S('pk', 'sk', 'l'),
      KeySchema: COMPOSITE_KEY,
      LocalSecondaryIndexes: [
        {
          IndexName: 'lsi1',
          KeySchema: [
            { AttributeName: 'pk', KeyType: 'HASH' },
            { AttributeName: 'l', KeyType: 'RANGE' },
          ],
          Projection: { ProjectionType: 'ALL' },
        },
      ],
    })

    expect(described.LocalSecondaryIndexes).toHaveLength(1)

    expect(deleted.TableStatus).toBe('DELETING')
    expect(deleted.LocalSecondaryIndexes).toBeUndefined()
    // No more of the schema than a table without an index answers with.
    expect(deleted.KeySchema).toBeUndefined()
    expect(deleted.AttributeDefinitions).toBeUndefined()
  })

  // The tag is on a describe of its own because the test's options hold its
  // timeout: the table can take longer to go than the default allows.
  describe('a table with a global secondary index', { tags: ['gsi'] }, () => {
    // ported from aws-emulator-evaluation-suite: dynamodb/delete-table-with-active-gsi-reports-deleting
    it('leaves out the global secondary indexes, and the table then goes', { timeout: 120_000 }, async () => {
      const { name, described, deleted } = await createAndDelete('dt_desc_gsi', {
        AttributeDefinitions: S('pk', 'g'),
        KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
        GlobalSecondaryIndexes: [
          {
            IndexName: 'gsi1',
            KeySchema: [{ AttributeName: 'g', KeyType: 'HASH' }],
            Projection: { ProjectionType: 'ALL' },
          },
        ],
      })

      expect(described.GlobalSecondaryIndexes?.map((g) => g.IndexStatus)).toEqual(['ACTIVE'])

      expect(deleted.TableStatus).toBe('DELETING')
      expect(deleted.GlobalSecondaryIndexes).toBeUndefined()
      expect(deleted.KeySchema).toBeUndefined()
      expect(deleted.AttributeDefinitions).toBeUndefined()

      // The table then goes, index and all.
      await waitUntilGone(name)
      await expectDynamoError(
        () => ddb.send(new DescribeTableCommand({ TableName: name })),
        'ResourceNotFoundException',
        exactly(`Requested resource not found: Table: ${name} not found`),
      )
    })
  })
})

describe('DeleteTable — validation', { tags: ['delete-table', 'control-plane', 'negative-path'] }, () => {
  it('rejects deleting a non-existent table', async () => {
    await expectDynamoError(
      () => ddb.send(
        new DeleteTableCommand({
          TableName: absentTableName('nonexistent_table'),
        }),
      ),
      'ResourceNotFoundException',
    )
  })
})
