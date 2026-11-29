import {
  BatchGetItemCommand,
  BatchWriteItemCommand,
  DeleteItemCommand,
  DescribeTableCommand,
  GetItemCommand,
  PutItemCommand,
  QueryCommand,
  ScanCommand,
  TransactGetItemsCommand,
  TransactWriteItemsCommand,
  UpdateItemCommand,
  type AttributeValue,
} from '@aws-sdk/client-dynamodb'
// One line, so the tag guard reads it as an import and not as a statement sent.
import { BatchExecuteStatementCommand, ExecuteStatementCommand, ExecuteTransactionCommand } from '@aws-sdk/client-dynamodb'
import { ddb } from '../../../src/client.js'
import { isUnsupportedFault, skipUnlessSupported } from '../../../src/infra.js'
import { absentTableName, cleanupItems, declareTables, expectDynamoError, hashTableDef } from '../../../src/helpers.js'

declareTables(hashTableDef)

// TableName takes a table's ARN as well as its name. Both address one table:
// what one spelling writes the other reads, and a response that names the
// table (ConsumedCapacity, the BatchGetItem Responses map) names it the way
// the request did. The ARN is always the one DescribeTable reports for the
// shared table, so nothing here depends on an account or a Region.
// Captured in eu-west-2 and us-west-2, 2026-11-29.

type Item = Record<string, AttributeValue>

const NAME = hashTableDef.name
const S = (s: string): AttributeValue => ({ S: s })
const key = (pk: string): Item => ({ pk: S(pk) })

const keys: Item[] = []
const track = (pk: string): Item => {
  keys.push(key(pk))
  return key(pk)
}

let described: Promise<string> | undefined

/** The shared table's ARN, read from DescribeTable once. */
function tableArn(): Promise<string> {
  described ??= ddb
    .send(new DescribeTableCommand({ TableName: NAME }))
    .then((res) => {
      const arn = res.Table?.TableArn
      if (!arn) throw new Error(`DescribeTable returned no TableArn for ${NAME}`)
      return arn
    })
    .catch((e: unknown) => {
      // Let the next test ask again instead of replaying this failure.
      described = undefined
      throw e
    })
  return described
}

/** The ARN with one of its colon-separated segments replaced. A table ARN has six. */
const withSegment = (arn: string, index: number, value: string): string =>
  arn.split(':').map((s, i) => (i === index ? value : s)).join(':')

/** The same ARN naming a Region other than the table's own. */
const inAnotherRegion = (arn: string): string =>
  withSegment(arn, 3, arn.split(':')[3] === 'us-east-1' ? 'us-west-2' : 'us-east-1')

/** A well-formed ARN, in this account and Region, for a table that does not exist. */
const absentArn = (arn: string): string => withSegment(arn, 5, `table/${absentTableName('arn_absent_table')}`)

const read = async (TableName: string, pk: string): Promise<Item | undefined> =>
  (await ddb.send(new GetItemCommand({ TableName, Key: key(pk), ConsistentRead: true }))).Item

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * A validation message ending in this constraint. The envelope in front of
 * it, the echoed value and the member path are left to float, since their
 * rendering is not the same in every Region.
 */
const constraint = (text: string): RegExp => new RegExp(`failed to satisfy constraint: ${escapeRegExp(text)}$`)

const ARN_FORMAT =
  "Valid ARN format is 'arn:<awsPartition>:<vendor>:<region>:<subscriber>:resourceType/resourceName', " +
  'where Resource name must have length less than or equal to 255, ' +
  'Resource name must have length greater than or equal to 3, ' +
  'Resource name must satisfy regular expression pattern: [a-zA-Z0-9_.-]+'

// The batch operations report any unusable RequestItems key with one message,
// whatever is wrong with it.
const BATCH_KEY =
  'Map keys must satisfy constraint: [Valid resource name or resource arn must be given. ' +
  "Valid resource arn format is 'arn:<awsPartition>:<vendor>:<region>:<subscriber>:resourceType/resourceName', " +
  'where Resource name must have length less than or equal to 255, ' +
  'Resource name must have length greater than or equal to 3, ' +
  'Resource name must satisfy regular expression pattern: [a-zA-Z0-9_.-]+]'

const NAME_PATTERN = 'Member must satisfy regular expression pattern: [a-zA-Z0-9_.-]+'

describe('Table ARN as TableName - item operations', { tags: ['put-item', 'get-item', 'update-item', 'delete-item', 'query', 'scan', 'data-plane'] }, () => {
  afterAll(() => cleanupItems(NAME, keys))

  // ported from aws-emulator-evaluation-suite: dynamodb/table-arn-addresses-a-table-wherever-a-name-does
  it('reads by ARN what the name wrote, and by name what the ARN wrote', async () => {
    const arn = await tableArn()
    const byName = { ...track('arn-written-by-name'), d: S('written-by-name') }
    const byArn = { ...track('arn-written-by-arn'), d: S('written-by-arn') }

    await ddb.send(new PutItemCommand({ TableName: NAME, Item: byName }))
    await ddb.send(new PutItemCommand({ TableName: arn, Item: byArn }))

    // One table, not two stores keyed by the spelling.
    expect(await read(arn, 'arn-written-by-name')).toEqual(byName)
    expect(await read(NAME, 'arn-written-by-arn')).toEqual(byArn)
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/table-arn-addresses-a-table-wherever-a-name-does
  it('Query and Scan by ARN return the items the name holds', async () => {
    const arn = await tableArn()
    const item = { ...track('arn-query-scan'), d: S('seen') }
    await ddb.send(new PutItemCommand({ TableName: NAME, Item: item }))
    const values = { ExpressionAttributeValues: { ':p': S('arn-query-scan') } }

    const queried = await ddb.send(
      new QueryCommand({ TableName: arn, KeyConditionExpression: 'pk = :p', ...values, ConsistentRead: true }),
    )
    expect(queried.Items).toEqual([item])

    // The table is shared, so the scan filters for the one item and reads
    // every page.
    const scanned: Item[] = []
    let ExclusiveStartKey: Item | undefined
    do {
      const page = await ddb.send(
        new ScanCommand({ TableName: arn, FilterExpression: 'pk = :p', ...values, ConsistentRead: true, ExclusiveStartKey }),
      )
      scanned.push(...(page.Items ?? []))
      ExclusiveStartKey = page.LastEvaluatedKey
    } while (ExclusiveStartKey)
    expect(scanned).toEqual([item])
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/table-arn-addresses-a-table-wherever-a-name-does
  it('UpdateItem and DeleteItem by ARN change the item the name reads', async () => {
    const arn = await tableArn()
    const pk = 'arn-update-delete'
    await ddb.send(new PutItemCommand({ TableName: NAME, Item: { ...track(pk), d: S('before') } }))

    const updated = await ddb.send(
      new UpdateItemCommand({
        TableName: arn,
        Key: key(pk),
        UpdateExpression: 'SET d = :d',
        ExpressionAttributeValues: { ':d': S('after') },
        ReturnValues: 'ALL_NEW',
      }),
    )
    expect(updated.Attributes).toEqual({ pk: S(pk), d: S('after') })
    expect(await read(NAME, pk)).toEqual({ pk: S(pk), d: S('after') })

    const deleted = await ddb.send(new DeleteItemCommand({ TableName: arn, Key: key(pk), ReturnValues: 'ALL_OLD' }))
    expect(deleted.Attributes).toEqual({ pk: S(pk), d: S('after') })
    expect(await read(NAME, pk)).toBeUndefined()
  })

  it('ConsumedCapacity names the table the way the request did', async () => {
    const arn = await tableArn()
    const pk = 'arn-consumed-capacity'
    track(pk)
    const total = { ReturnConsumedCapacity: 'TOTAL' as const }

    const put = await ddb.send(new PutItemCommand({ TableName: arn, Item: key(pk), ...total }))
    const got = await ddb.send(new GetItemCommand({ TableName: arn, Key: key(pk), ...total }))
    const queried = await ddb.send(
      new QueryCommand({
        TableName: arn,
        KeyConditionExpression: 'pk = :p',
        ExpressionAttributeValues: { ':p': S(pk) },
        ...total,
      }),
    )
    // The ARN is echoed as it was sent, not resolved back to the bare name.
    expect(put.ConsumedCapacity?.TableName).toBe(arn)
    expect(got.ConsumedCapacity?.TableName).toBe(arn)
    expect(queried.ConsumedCapacity?.TableName).toBe(arn)

    const byName = await ddb.send(new GetItemCommand({ TableName: NAME, Key: key(pk), ...total }))
    expect(byName.ConsumedCapacity?.TableName).toBe(NAME)
  })
})

describe('Table ARN as TableName - batch operations', { tags: ['batch', 'data-plane'] }, () => {
  afterAll(() => cleanupItems(NAME, keys))

  it('BatchWriteItem takes the ARN as a RequestItems key', async () => {
    const arn = await tableArn()
    const one = { ...track('arn-batch-write-1'), v: S('1') }
    const two = { ...track('arn-batch-write-2'), v: S('2') }

    const res = await ddb.send(
      new BatchWriteItemCommand({
        RequestItems: { [arn]: [{ PutRequest: { Item: one } }, { PutRequest: { Item: two } }] },
        ReturnConsumedCapacity: 'TOTAL',
      }),
    )

    expect(res.UnprocessedItems).toEqual({})
    expect(res.ConsumedCapacity?.map((c) => c.TableName)).toEqual([arn])
    expect(await read(NAME, 'arn-batch-write-1')).toEqual(one)

    await ddb.send(
      new BatchWriteItemCommand({ RequestItems: { [arn]: [{ DeleteRequest: { Key: key('arn-batch-write-2') } }] } }),
    )
    expect(await read(NAME, 'arn-batch-write-2')).toBeUndefined()
  })

  it('BatchGetItem keys Responses and ConsumedCapacity by whichever spelling it was given', async () => {
    const arn = await tableArn()
    const item = { ...track('arn-batch-get'), v: S('1') }
    await ddb.send(new PutItemCommand({ TableName: NAME, Item: item }))
    const request = { Keys: [key('arn-batch-get'), key('arn-batch-get-missing')], ConsistentRead: true }

    const byArn = await ddb.send(
      new BatchGetItemCommand({ RequestItems: { [arn]: request }, ReturnConsumedCapacity: 'TOTAL' }),
    )
    // The Responses map is keyed by the ARN as sent, so a caller looking its
    // items up under the bare name would find nothing.
    expect(byArn.Responses).toEqual({ [arn]: [item] })
    expect(byArn.UnprocessedKeys).toEqual({})
    expect(byArn.ConsumedCapacity?.map((c) => c.TableName)).toEqual([arn])

    const byName = await ddb.send(
      new BatchGetItemCommand({ RequestItems: { [NAME]: request }, ReturnConsumedCapacity: 'TOTAL' }),
    )
    expect(byName.Responses).toEqual({ [NAME]: [item] })
    expect(byName.ConsumedCapacity?.map((c) => c.TableName)).toEqual([NAME])
  })

  it('refuses a RequestItems key that is not a table name or a table ARN in this Region', async () => {
    const arn = await tableArn()
    const pk = 'arn-batch-refused'
    track(pk)

    // Another Region's table ARN, an index ARN and a wrong resource type are
    // all answered alike: the batch operations do not say which part is wrong.
    for (const bad of [inAnotherRegion(arn), `${arn}/index/gsi1`, withSegment(arn, 5, `dummy/${NAME}`)]) {
      await expectDynamoError(
        () => ddb.send(new BatchGetItemCommand({ RequestItems: { [bad]: { Keys: [key(pk)] } } })),
        'ValidationException',
        constraint(BATCH_KEY),
      )
      await expectDynamoError(
        () => ddb.send(new BatchWriteItemCommand({ RequestItems: { [bad]: [{ PutRequest: { Item: key(pk) } }] } })),
        'ValidationException',
        constraint(BATCH_KEY),
      )
    }

    expect(await read(NAME, pk)).toBeUndefined()
  })
})

describe('Table ARN as TableName - transactions', { tags: ['transactions', 'data-plane'] }, () => {
  skipUnlessSupported(() => ddb.send(new TransactWriteItemsCommand({ TransactItems: [] })))

  afterAll(() => cleanupItems(NAME, keys))

  it('TransactWriteItems takes the ARN in Put, Update, Delete and ConditionCheck', async () => {
    const arn = await tableArn()
    for (const pk of ['arn-tx-update', 'arn-tx-delete', 'arn-tx-check']) {
      await ddb.send(new PutItemCommand({ TableName: NAME, Item: { ...track(pk), v: S('seed') } }))
    }
    track('arn-tx-put')

    const res = await ddb.send(
      new TransactWriteItemsCommand({
        TransactItems: [
          { Put: { TableName: arn, Item: { ...key('arn-tx-put'), v: S('put') } } },
          {
            Update: {
              TableName: arn,
              Key: key('arn-tx-update'),
              UpdateExpression: 'SET v = :v',
              ExpressionAttributeValues: { ':v': S('updated') },
            },
          },
          { Delete: { TableName: arn, Key: key('arn-tx-delete') } },
          { ConditionCheck: { TableName: arn, Key: key('arn-tx-check'), ConditionExpression: 'attribute_exists(pk)' } },
        ],
        ReturnConsumedCapacity: 'TOTAL',
      }),
    )

    expect(res.ConsumedCapacity?.map((c) => c.TableName)).toEqual([arn])
    expect(await read(NAME, 'arn-tx-put')).toEqual({ ...key('arn-tx-put'), v: S('put') })
    expect(await read(NAME, 'arn-tx-update')).toEqual({ ...key('arn-tx-update'), v: S('updated') })
    expect(await read(NAME, 'arn-tx-delete')).toBeUndefined()
  })

  it('TransactGetItems reads by ARN, alone or beside the name', async () => {
    const arn = await tableArn()
    const one = { ...track('arn-tx-get-1'), v: S('1') }
    const two = { ...track('arn-tx-get-2'), v: S('2') }
    await ddb.send(new PutItemCommand({ TableName: NAME, Item: one }))
    await ddb.send(new PutItemCommand({ TableName: NAME, Item: two }))

    const byArn = await ddb.send(
      new TransactGetItemsCommand({
        TransactItems: [{ Get: { TableName: arn, Key: key('arn-tx-get-1') } }],
        ReturnConsumedCapacity: 'TOTAL',
      }),
    )
    expect(byArn.Responses).toEqual([{ Item: one }])
    expect(byArn.ConsumedCapacity?.map((c) => c.TableName)).toEqual([arn])

    const mixed = await ddb.send(
      new TransactGetItemsCommand({
        TransactItems: [
          { Get: { TableName: arn, Key: key('arn-tx-get-1') } },
          { Get: { TableName: NAME, Key: key('arn-tx-get-2') } },
          { Get: { TableName: arn, Key: key('arn-tx-get-missing') } },
        ],
      }),
    )
    expect(mixed.Responses).toEqual([{ Item: one }, { Item: two }, {}])
  })

  it('counts the ARN and the name as one item when a transaction names both', async () => {
    const arn = await tableArn()
    const pk = 'arn-tx-same-item'
    track(pk)

    await expectDynamoError(
      () =>
        ddb.send(
          new TransactWriteItemsCommand({
            TransactItems: [
              { Put: { TableName: arn, Item: key(pk) } },
              { Put: { TableName: NAME, Item: key(pk) } },
            ],
          }),
        ),
      'ValidationException',
      'Transaction request cannot include multiple operations on one item',
    )

    expect(await read(NAME, pk)).toBeUndefined()
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/transact-get-and-write-items-table-arn-naming-another-region-rejected
  it('refuses an ARN naming another Region, and writes nothing', async () => {
    const arn = await tableArn()
    const elsewhere = inAnotherRegion(arn)
    const pk = 'arn-tx-other-region'
    track(pk)

    await expectDynamoError(
      () => ddb.send(new TransactGetItemsCommand({ TransactItems: [{ Get: { TableName: elsewhere, Key: key(pk) } }] })),
      'ValidationException',
      constraint('Invalid AWS region'),
    )
    await expectDynamoError(
      () =>
        ddb.send(
          new TransactWriteItemsCommand({ TransactItems: [{ Put: { TableName: elsewhere, Item: { ...key(pk), v: S('never') } } }] }),
        ),
      'ValidationException',
      constraint('Invalid AWS region'),
    )

    expect(await read(NAME, pk)).toBeUndefined()
  })
})

describe('Table ARN in a PartiQL statement', { tags: ['partiql', 'data-plane', 'negative-path'] }, () => {
  let supported = true

  beforeAll(async () => {
    try {
      await ddb.send(new ExecuteStatementCommand({ Statement: `SELECT * FROM "${NAME}" WHERE pk = 'arn-partiql-canary'` }))
    } catch (e: unknown) {
      // The same probe the PartiQL files use: an unsupported fault, or the
      // credentials rejection one target declines PartiQL with, skips the block.
      if (isUnsupportedFault(e) || (e instanceof Error && e.name === 'UnrecognizedClientException')) {
        supported = false
      }
    }
  })

  beforeEach(({ skip }) => {
    if (!supported) skip()
  })

  afterAll(() => cleanupItems(NAME, keys))

  // A statement holds a table to the table-name rules, and an ARN's colons
  // and slash break them. Quoting the ARN does not make it a name.
  const NAME_RULE = "Table name should be within the length [3, 255] and only contain 'a-z', 'A-Z', '0-9', '-', '_', '.'."

  it('ExecuteStatement refuses an ARN where a statement names its table', async () => {
    const arn = await tableArn()
    const pk = 'arn-partiql-insert'
    track(pk)
    await ddb.send(new PutItemCommand({ TableName: NAME, Item: { ...track('arn-partiql-row'), v: S('kept') } }))

    for (const Statement of [
      `SELECT * FROM "${arn}" WHERE pk = 'arn-partiql-row'`,
      `INSERT INTO "${arn}" VALUE {'pk': '${pk}'}`,
      `UPDATE "${arn}" SET v = 'changed' WHERE pk = 'arn-partiql-row'`,
      `DELETE FROM "${arn}" WHERE pk = 'arn-partiql-row'`,
    ]) {
      await expectDynamoError(
        () => ddb.send(new ExecuteStatementCommand({ Statement })),
        'ValidationException',
        new RegExp(`^${escapeRegExp(NAME_RULE)}$`),
      )
    }

    expect(await read(NAME, pk)).toBeUndefined()
    expect(await read(NAME, 'arn-partiql-row')).toEqual({ ...key('arn-partiql-row'), v: S('kept') })
  })

  it('BatchExecuteStatement and ExecuteTransaction refuse it too', async () => {
    const arn = await tableArn()
    const Statement = `SELECT * FROM "${arn}" WHERE pk = 'arn-partiql-row'`

    // The batch call itself succeeds and reports the refusal in the statement's slot.
    const batch = await ddb.send(new BatchExecuteStatementCommand({ Statements: [{ Statement }] }))
    expect(batch.Responses).toEqual([{ Error: { Code: 'ValidationError', Message: NAME_RULE } }])

    await expectDynamoError(
      () => ddb.send(new ExecuteTransactionCommand({ TransactStatements: [{ Statement }] })),
      'ValidationException',
      new RegExp(`${escapeRegExp(NAME_RULE)}$`),
    )
  })
})

describe('Table ARN as TableName - refusals', { tags: ['put-item', 'get-item', 'update-item', 'query', 'scan', 'data-plane', 'negative-path'] }, () => {
  afterAll(() => cleanupItems(NAME, keys))

  const SMUGGLED = 'arn-refused-write'
  const get = (TableName: string) => () => ddb.send(new GetItemCommand({ TableName, Key: key('arn-refused-read') }))
  const put = (TableName: string) => () => ddb.send(new PutItemCommand({ TableName, Item: key(SMUGGLED) }))

  /** GetItem and PutItem both refuse `TableName` with this constraint. */
  async function refused(TableName: string, text: string): Promise<void> {
    await expectDynamoError(get(TableName), 'ValidationException', constraint(text))
    await expectDynamoError(put(TableName), 'ValidationException', constraint(text))
  }

  it('answers ResourceNotFoundException for a well-formed ARN whose table does not exist', async () => {
    const absent = absentArn(await tableArn())
    const values = { ExpressionAttributeValues: { ':v': S('x') } }

    // The same answer a missing table gets by name.
    for (const send of [
      get(absent),
      put(absent),
      () => ddb.send(new UpdateItemCommand({ TableName: absent, Key: key('k'), UpdateExpression: 'SET x = :v', ...values })),
      () => ddb.send(new QueryCommand({ TableName: absent, KeyConditionExpression: 'pk = :v', ...values })),
      () => ddb.send(new ScanCommand({ TableName: absent })),
    ]) {
      await expectDynamoError(send, 'ResourceNotFoundException', /^Requested resource not found$/)
    }
  })

  it('refuses an ARN naming another Region before looking for the table', async () => {
    const arn = await tableArn()
    track(SMUGGLED)

    // The table exists in this Region under the same name and account. The
    // Region segment alone decides it, whether or not such a Region exists.
    await refused(inAnotherRegion(arn), 'Invalid AWS region')
    await refused(withSegment(arn, 3, 'xx-nowhere-9'), 'Invalid AWS region')
    await expectDynamoError(
      () =>
        ddb.send(
          new QueryCommand({
            TableName: inAnotherRegion(arn),
            KeyConditionExpression: 'pk = :p',
            ExpressionAttributeValues: { ':p': S('k') },
          }),
        ),
      'ValidationException',
      constraint('Invalid AWS region'),
    )

    expect(await read(NAME, SMUGGLED)).toBeUndefined()
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/table-arn-accepted-wherever-table-name-is
  it('refuses an ARN whose resource is not a table: another type, an index, a stream', async () => {
    const arn = await tableArn()
    track(SMUGGLED)

    // A resource type other than `table` is named as the fault.
    await refused(withSegment(arn, 5, `dummy/${NAME}`), 'Invalid resource type')
    await refused(withSegment(arn, 5, `stream/${NAME}`), 'Invalid resource type')
    // An index ARN and a stream ARN start as the table's ARN and carry more
    // after the name, which makes them malformed as table ARNs.
    await refused(`${arn}/index/gsi1`, ARN_FORMAT)
    await refused(`${arn}/stream/2026-01-01T00:00:00.000`, ARN_FORMAT)

    expect(await read(NAME, SMUGGLED)).toBeUndefined()
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/table-arn-addresses-a-table-wherever-a-name-does
  it('refuses a name with a slash and an ARN missing a segment, and stores nothing', async () => {
    const arn = await tableArn()
    track(SMUGGLED)

    // A slash is legal only inside an ARN, so this is judged as a bare name.
    await refused(`${NAME}/x`, NAME_PATTERN)
    // An empty vendor, an empty Region, no slash before the name.
    await refused(withSegment(arn, 2, ''), ARN_FORMAT)
    await refused(withSegment(arn, 3, ''), ARN_FORMAT)
    await refused(withSegment(arn, 5, `table${NAME}`), ARN_FORMAT)

    // Read back under both spellings: no refused write reached the table.
    expect(await read(NAME, SMUGGLED)).toBeUndefined()
    expect(await read(arn, SMUGGLED)).toBeUndefined()
  })

  it('names the faulty segment of an otherwise well-formed ARN', async () => {
    const arn = await tableArn()
    track(SMUGGLED)

    await refused(withSegment(arn, 1, 'aws-nowhere'), 'Invalid AWS partition')
    await refused(withSegment(arn, 2, 's3'), 'Invalid vendor code')
    // The account is called the subscriber, and has to be twelve digits.
    await refused(withSegment(arn, 4, '12345'), 'Invalid subscriber ID')
    await refused(withSegment(arn, 4, ''), 'Invalid subscriber ID')
    // The table name inside the ARN is held to the table-name rules.
    await refused(withSegment(arn, 5, 'table/ab'), 'Table name of ARN must have length greater than or equal to 3')
    await refused(
      withSegment(arn, 5, 'table/a*b'),
      'Table name of ARN must satisfy regular expression pattern: [a-zA-Z0-9_.-]+',
    )

    expect(await read(NAME, SMUGGLED)).toBeUndefined()
  })
})
