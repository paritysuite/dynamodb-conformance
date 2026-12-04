import {
  CreateTableCommand,
  DescribeTableCommand,
  DynamoDBServiceException,
  ListTablesCommand,
  type CreateTableCommandInput,
} from '@aws-sdk/client-dynamodb'
import { ddb } from '../../../src/client.js'
import { indeterminateFrom } from '../../../src/indeterminate.js'
import {
  uniqueTableName,
  waitUntilActive,
  deleteTable,
  expectDynamoError,
  hashTableDef,
  declareTables,
} from '../../../src/helpers.js'

declareTables(hashTableDef)

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** The whole message, not a part of it. */
const exactly = (text: string): RegExp => new RegExp(`^${escapeRegExp(text)}$`)

describe('CreateTable — basic', { tags: ['create-table', 'control-plane'] }, () => {
  const tablesToCleanup: string[] = []

  afterAll(async () => {
    await Promise.all(tablesToCleanup.map(deleteTable))
  })

  it('creates a hash-only table with PROVISIONED billing', async () => {
    const name = uniqueTableName('ct_hash')
    tablesToCleanup.push(name)

    await ddb.send(
      new CreateTableCommand({
        TableName: name,
        AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
        KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
        ProvisionedThroughput: {
          ReadCapacityUnits: 5,
          WriteCapacityUnits: 5,
        },
      }),
    )

    await waitUntilActive(name)

    const desc = await ddb.send(new DescribeTableCommand({ TableName: name }))
    const table = desc.Table!
    expect(table.TableStatus).toBe('ACTIVE')
    expect(table.TableName).toBe(name)
    expect(table.KeySchema).toEqual([
      { AttributeName: 'pk', KeyType: 'HASH' },
    ])
    expect(table.AttributeDefinitions).toEqual([
      { AttributeName: 'pk', AttributeType: 'S' },
    ])
  })

  it('creates a composite key table', async () => {
    const name = uniqueTableName('ct_composite')
    tablesToCleanup.push(name)

    await ddb.send(
      new CreateTableCommand({
        TableName: name,
        AttributeDefinitions: [
          { AttributeName: 'pk', AttributeType: 'S' },
          { AttributeName: 'sk', AttributeType: 'N' },
        ],
        KeySchema: [
          { AttributeName: 'pk', KeyType: 'HASH' },
          { AttributeName: 'sk', KeyType: 'RANGE' },
        ],
        ProvisionedThroughput: {
          ReadCapacityUnits: 5,
          WriteCapacityUnits: 5,
        },
      }),
    )

    await waitUntilActive(name)

    const desc = await ddb.send(new DescribeTableCommand({ TableName: name }))
    expect(desc.Table!.KeySchema).toEqual([
      { AttributeName: 'pk', KeyType: 'HASH' },
      { AttributeName: 'sk', KeyType: 'RANGE' },
    ])
  })

  it('creates a table with PAY_PER_REQUEST billing', async () => {
    const name = uniqueTableName('ct_ondemand')
    tablesToCleanup.push(name)

    await ddb.send(
      new CreateTableCommand({
        TableName: name,
        AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
        KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
        BillingMode: 'PAY_PER_REQUEST',
      }),
    )

    await waitUntilActive(name)

    const desc = await ddb.send(new DescribeTableCommand({ TableName: name }))
    expect(desc.Table!.BillingModeSummary?.BillingMode).toBe('PAY_PER_REQUEST')
  })

  it('returns the table in ListTables after creation', async () => {
    const name = uniqueTableName('ct_list')
    tablesToCleanup.push(name)

    await ddb.send(
      new CreateTableCommand({
        TableName: name,
        AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
        KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
        BillingMode: 'PAY_PER_REQUEST',
      }),
    )

    await waitUntilActive(name)

    const list = await ddb.send(new ListTablesCommand({}))
    expect(list.TableNames).toContain(name)
  })
})

describe('CreateTable — TableId', { tags: ['create-table', 'control-plane'] }, () => {
  const tablesToCleanup: string[] = []

  afterAll(async () => {
    await Promise.all(tablesToCleanup.map(deleteTable))
  })

  it('returns a TableId on CreateTable that matches the subsequent DescribeTable', async () => {
    const name = uniqueTableName('ct_tableid')
    tablesToCleanup.push(name)

    const created = await ddb.send(
      new CreateTableCommand({
        TableName: name,
        AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
        KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
        BillingMode: 'PAY_PER_REQUEST',
      }),
    )

    const createId = created.TableDescription!.TableId
    expect(typeof createId).toBe('string')
    expect(createId!.length).toBeGreaterThan(0)

    await waitUntilActive(name)

    const desc = await ddb.send(new DescribeTableCommand({ TableName: name }))
    // The id assigned at creation persists and is reported identically by DescribeTable.
    expect(desc.Table!.TableId).toBe(createId)
  })
})

describe('CreateTable — validation', { tags: ['create-table', 'control-plane', 'negative-path'] }, () => {
  it('rejects a table name shorter than 3 characters', async () => {
    await expectDynamoError(
      () => ddb.send(
        new CreateTableCommand({
          TableName: 'ab',
          AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
          KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
          BillingMode: 'PAY_PER_REQUEST',
        }),
      ),
      'ValidationException',
    )
  })

  it('rejects a table name longer than 255 characters', async () => {
    await expectDynamoError(
      () => ddb.send(
        new CreateTableCommand({
          TableName: 'a'.repeat(256),
          AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
          KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
          BillingMode: 'PAY_PER_REQUEST',
        }),
      ),
      'ValidationException',
    )
  })

  it('rejects a table name with invalid characters', async () => {
    await expectDynamoError(
      () => ddb.send(
        new CreateTableCommand({
          TableName: 'invalid;name',
          AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
          KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
          BillingMode: 'PAY_PER_REQUEST',
        }),
      ),
      'ValidationException',
    )
  })

  it('rejects duplicate table creation with ResourceInUseException', async () => {
    await expectDynamoError(
      () => ddb.send(
        new CreateTableCommand({
          TableName: hashTableDef.name,
          AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
          KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
          BillingMode: 'PAY_PER_REQUEST',
        }),
      ),
      'ResourceInUseException',
    )
  })

  it('rejects missing KeySchema', async () => {
    await expectDynamoError(
      () => ddb.send(
        new CreateTableCommand({
          TableName: uniqueTableName('ct_nokey'),
          AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
          KeySchema: [],
          BillingMode: 'PAY_PER_REQUEST',
        }),
      ),
      'ValidationException',
    )
  })

  it('rejects unused AttributeDefinitions', async () => {
    await expectDynamoError(
      () => ddb.send(
        new CreateTableCommand({
          TableName: uniqueTableName('ct_unused_attr'),
          AttributeDefinitions: [
            { AttributeName: 'pk', AttributeType: 'S' },
            { AttributeName: 'extra', AttributeType: 'N' },
          ],
          KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
          BillingMode: 'PAY_PER_REQUEST',
        }),
      ),
      'ValidationException',
    )
  })

  // PAY_PER_REQUEST tables have no provisioned capacity; supplying ProvisionedThroughput
  // alongside it is contradictory. Parity with the UpdateTable rule already pinned.
  it('rejects PAY_PER_REQUEST with ProvisionedThroughput specified', async () => {
    await expectDynamoError(
      () => ddb.send(
        new CreateTableCommand({
          TableName: uniqueTableName('ct_ppr_with_tp'),
          AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
          KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
          BillingMode: 'PAY_PER_REQUEST',
          ProvisionedThroughput: { ReadCapacityUnits: 5, WriteCapacityUnits: 5 },
        }),
      ),
      'ValidationException',
    )
  })

  // ProjectionType INCLUDE means "key attributes plus this explicit list"; the list is
  // mandatory, so INCLUDE without NonKeyAttributes is rejected.
  it('rejects a GSI INCLUDE projection without NonKeyAttributes', { tags: ['gsi'] }, async () => {
    await expectDynamoError(
      () => ddb.send(
        new CreateTableCommand({
          TableName: uniqueTableName('ct_gsi_include_nonk'),
          AttributeDefinitions: [
            { AttributeName: 'pk', AttributeType: 'S' },
            { AttributeName: 'gsipk', AttributeType: 'S' },
          ],
          KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
          BillingMode: 'PAY_PER_REQUEST',
          GlobalSecondaryIndexes: [
            {
              IndexName: 'gsi_inc',
              KeySchema: [{ AttributeName: 'gsipk', KeyType: 'HASH' }],
              Projection: { ProjectionType: 'INCLUDE' },
            },
          ],
        }),
      ),
      'ValidationException',
    )
  })

  // StreamViewType only has meaning when streams are enabled; pairing it with
  // StreamEnabled:false is contradictory and rejected.
  it('rejects StreamSpecification with StreamEnabled false plus a StreamViewType', async () => {
    await expectDynamoError(
      () => ddb.send(
        new CreateTableCommand({
          TableName: uniqueTableName('ct_stream_false_vt'),
          AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
          KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
          BillingMode: 'PAY_PER_REQUEST',
          StreamSpecification: {
            StreamEnabled: false,
            StreamViewType: 'NEW_AND_OLD_IMAGES',
          },
        }),
      ),
      'ValidationException',
    )
  })

  // The cases below were captured in eu-west-2 and us-west-2, 2026-11-30. Each
  // names a table of its own and registers it first, so a target that creates
  // the table leaves nothing behind.
  const refusedTables: string[] = []

  afterAll(async () => {
    // A table that was created after all cannot be deleted until it is ACTIVE.
    // One that was refused is not there to wait for.
    await Promise.all(
      refusedTables.map((name) => waitUntilActive(name).then(() => deleteTable(name)).catch(() => {})),
    )
  })

  /** CreateTable for a hash-only table, with these members beside the name and the key. */
  const create = (base: string, extra: Partial<CreateTableCommandInput>) => {
    const TableName = uniqueTableName(base)
    refusedTables.push(TableName)
    return {
      TableName,
      send: () =>
        ddb.send(
          new CreateTableCommand({
            TableName,
            AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
            KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
            ...extra,
          }),
        ),
    }
  }

  /**
   * A refusal that lists the values a member may take. The values are compared
   * as a set. The order they are listed in is not pinned: it follows no rule a
   * target could be held to (OLD_IMAGE, KEYS_ONLY, NEW_AND_OLD_IMAGES, NEW_IMAGE
   * for a StreamViewType when this was captured).
   */
  async function expectOutsideEnum(
    send: () => Promise<unknown>,
    value: string,
    member: string,
    allowed: string[],
  ): Promise<void> {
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
    const { message } = thrown as DynamoDBServiceException
    const head =
      `1 validation error detected: Value '${value}' at '${member}' failed to satisfy constraint: ` +
      'Member must satisfy enum value set: ['
    expect(message.startsWith(head) && message.endsWith(']'), message).toBe(true)
    expect(message.slice(head.length, -1).split(', ').sort()).toEqual([...allowed].sort())
  }

  // With no BillingMode the table is PROVISIONED, and a provisioned table needs
  // its throughput. Naming PROVISIONED without throughput is answered the same.
  it('rejects a table given neither BillingMode nor ProvisionedThroughput', async () => {
    const message =
      'One or more parameter values were invalid: ReadCapacityUnits and WriteCapacityUnits ' +
      'must both be specified when BillingMode is PROVISIONED'

    await expectDynamoError(create('ct_no_billing', {}).send, 'ValidationException', exactly(message))
    await expectDynamoError(
      create('ct_prov_no_tp', { BillingMode: 'PROVISIONED' }).send,
      'ValidationException',
      exactly(message),
    )
  })

  it('rejects a StreamViewType outside the enum', async () => {
    await expectOutsideEnum(
      create('ct_bad_viewtype', {
        BillingMode: 'PAY_PER_REQUEST',
        // @ts-expect-error -- testing a StreamViewType outside the enum
        StreamSpecification: { StreamEnabled: true, StreamViewType: 'BOGUS' },
      }).send,
      'BOGUS',
      'streamSpecification.streamViewType',
      ['KEYS_ONLY', 'NEW_IMAGE', 'OLD_IMAGE', 'NEW_AND_OLD_IMAGES'],
    )
  })

  it('rejects an SSEType outside the enum', async () => {
    await expectOutsideEnum(
      create('ct_bad_ssetype', {
        BillingMode: 'PAY_PER_REQUEST',
        // @ts-expect-error -- testing an SSEType outside the enum
        SSESpecification: { Enabled: true, SSEType: 'BOGUS' },
      }).send,
      'BOGUS',
      'sSESpecification.sSEType',
      ['AES256', 'KMS'],
    )
  })

  // AES256 is in the enum, so it passes the check above. It is then refused as
  // a type that is not supported.
  it('rejects SSEType AES256 as not supported', async () => {
    await expectDynamoError(
      create('ct_sse_aes256', {
        BillingMode: 'PAY_PER_REQUEST',
        SSESpecification: { Enabled: true, SSEType: 'AES256' },
      }).send,
      'ValidationException',
      exactly('One or more parameter values were invalid: SSEType AES256 is not supported'),
    )
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/create-table-rejects-invalid-table-class-value
  it('rejects a TableClass outside the enum and creates no table', async () => {
    const { TableName, send } = create('ct_bad_class', {
      BillingMode: 'PAY_PER_REQUEST',
      // @ts-expect-error -- testing a TableClass outside the enum
      TableClass: 'FREQUENT_ACCESS',
    })

    await expectDynamoError(
      send,
      'ValidationException',
      exactly(
        'Invalid table-class parameter provided. Please try again with a valid table-class value: ' +
          '[STANDARD, STANDARD_INFREQUENT_ACCESS].',
      ),
    )
    await expectDynamoError(
      () => ddb.send(new DescribeTableCommand({ TableName })),
      'ResourceNotFoundException',
    )
  })
})
