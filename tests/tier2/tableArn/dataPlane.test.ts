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
import { skipUnlessSupported, probeTransactWrite } from '../../../src/infra.js'
import { declinesPartiql, probeSupport, skipIfDeclined, SUPPORTED, type ProbeOutcome } from '../../../src/probe.js'
import { observeSplit } from '../../../src/observation-sink.js'
import {
  absentTableName,
  cleanupItems,
  declareTables,
  expectDynamoError,
  hashNTableDef,
  hashTableDef,
} from '../../../src/helpers.js'

declareTables(hashTableDef, hashNTableDef)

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

/**
 * The same ARN under an account that is not this one. Whatever account the
 * target reports as its own, the ARN names a different one, and `nth` picks
 * between two of them.
 */
const inAnotherAccount = (arn: string, nth: 0 | 1 = 0): string =>
  withSegment(arn, 4, ['000000000000', '111111111111', '222222222222'].filter((a) => a !== arn.split(':')[4])[nth])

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

const BOGUS_CAPACITY = { ReturnConsumedCapacity: 'BOGUS' as any }

// UpdateItem words this without the `1 validation error detected: ` the
// other operations put in front of it, so only the constraint is matched.
const CAPACITY_ENUM =
  /Value 'BOGUS' at 'returnConsumedCapacity' failed to satisfy constraint: Member must satisfy enum value set: \[INDEXES, TOTAL, NONE\]$/

const SINGLE_ACCOUNT = /^Invalid request! All tables in the request must be from a single account\.$/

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

  it('ReturnConsumedCapacity INDEXES names the table by its ARN too', async () => {
    const arn = await tableArn()
    const item = { ...track('arn-batch-indexes'), v: S('1') }

    const wrote = await ddb.send(
      new BatchWriteItemCommand({
        RequestItems: { [arn]: [{ PutRequest: { Item: item } }] },
        ReturnConsumedCapacity: 'INDEXES',
      }),
    )
    expect(wrote.ConsumedCapacity).toEqual([{ TableName: arn, CapacityUnits: 1, Table: { CapacityUnits: 1 } }])

    const got = await ddb.send(
      new BatchGetItemCommand({
        RequestItems: { [arn]: { Keys: [key('arn-batch-indexes')], ConsistentRead: true } },
        ReturnConsumedCapacity: 'INDEXES',
      }),
    )
    expect(got.Responses).toEqual({ [arn]: [item] })
    expect(got.ConsumedCapacity).toEqual([{ TableName: arn, CapacityUnits: 1, Table: { CapacityUnits: 1 } }])
  })

  it('names each table the way the request did when one is given by ARN and another by name', async () => {
    const arn = await tableArn()
    const OTHER_TABLE = hashNTableDef.name
    const byArn = { ...track('arn-batch-two-tables'), v: S('1') }
    const byName = { pk: { N: '7500001' }, v: S('2') }

    try {
      const wrote = await ddb.send(
        new BatchWriteItemCommand({
          RequestItems: { [arn]: [{ PutRequest: { Item: byArn } }], [OTHER_TABLE]: [{ PutRequest: { Item: byName } }] },
          ReturnConsumedCapacity: 'TOTAL',
        }),
      )
      expect(wrote.UnprocessedItems).toEqual({})
      // The entries come back in no particular order.
      expect(wrote.ConsumedCapacity?.map((c) => c.TableName).sort()).toEqual([arn, OTHER_TABLE].sort())

      const got = await ddb.send(
        new BatchGetItemCommand({
          RequestItems: {
            [arn]: { Keys: [key('arn-batch-two-tables')], ConsistentRead: true },
            [OTHER_TABLE]: { Keys: [{ pk: { N: '7500001' } }], ConsistentRead: true },
          },
          ReturnConsumedCapacity: 'TOTAL',
        }),
      )
      expect(got.Responses).toEqual({ [arn]: [byArn], [OTHER_TABLE]: [byName] })
      expect(got.UnprocessedKeys).toEqual({})
      expect(got.ConsumedCapacity?.map((c) => c.TableName).sort()).toEqual([arn, OTHER_TABLE].sort())
    } finally {
      await cleanupItems(OTHER_TABLE, [{ pk: { N: '7500001' } }])
    }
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
  skipUnlessSupported(probeTransactWrite)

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
  let probe: ProbeOutcome = SUPPORTED

  beforeAll(async () => {
    // The same probe the PartiQL files use: an unsupported fault, or the
    // credentials rejection one target declines PartiQL with, skips the block.
    probe = await probeSupport(async () => {
      await ddb.send(new ExecuteStatementCommand({ Statement: `SELECT * FROM "${NAME}" WHERE pk = 'arn-partiql-canary'` }))
    }, { declines: declinesPartiql })
  })

  beforeEach((ctx) => {
    skipIfDeclined(ctx, probe)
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

// An ARN that is well formed in every segment, in this Region, under an
// account that is not the caller's. Nothing here can reach such a table, so
// each operation answers AccessDeniedException. What decides the answer when
// the request has a second fault is whether that fault shows without the
// table: a member constraint or an expression that does not parse is reported
// first, as it would be for any table, while a fault that needs the table's
// key schema is never reached. BatchWriteItem is the exception, and checks the
// account before anything else in the request.
// Captured in eu-west-2 and us-west-2, 2026-11-30, with the same answers for a
// table name that exists in the caller's account and for one that does not.
describe('Table ARN as TableName - another account', { tags: ['put-item', 'get-item', 'update-item', 'delete-item', 'query', 'scan', 'data-plane', 'negative-path'] }, () => {
  afterAll(() => cleanupItems(NAME, keys))

  const values = { ExpressionAttributeValues: { ':v': S('x') } }

  it('answers AccessDeniedException to every item operation, and writes nothing', async () => {
    const other = inAnotherAccount(await tableArn())
    const put = track('arn-other-account-put')
    const updated = track('arn-other-account-update')

    for (const send of [
      () => ddb.send(new GetItemCommand({ TableName: other, Key: key('arn-other-account-get') })),
      () => ddb.send(new PutItemCommand({ TableName: other, Item: put })),
      () => ddb.send(new UpdateItemCommand({ TableName: other, Key: updated, UpdateExpression: 'SET v = :v', ...values })),
      () => ddb.send(new DeleteItemCommand({ TableName: other, Key: key('arn-other-account-delete') })),
      () => ddb.send(new QueryCommand({ TableName: other, KeyConditionExpression: 'pk = :v', ...values })),
      () => ddb.send(new ScanCommand({ TableName: other })),
    ]) {
      await expectDynamoError(send, 'AccessDeniedException')
    }

    // The caller's own table of that name took neither write.
    expect(await read(NAME, 'arn-other-account-put')).toBeUndefined()
    expect(await read(NAME, 'arn-other-account-update')).toBeUndefined()
  })

  it('judges the other segments of the ARN before the account', async () => {
    const other = inAnotherAccount(await tableArn())

    for (const [TableName, text] of [
      [inAnotherRegion(other), 'Invalid AWS region'],
      [withSegment(other, 5, `dummy/${NAME}`), 'Invalid resource type'],
      [withSegment(other, 5, 'table/ab'), 'Table name of ARN must have length greater than or equal to 3'],
    ]) {
      await expectDynamoError(
        () => ddb.send(new GetItemCommand({ TableName, Key: key('arn-other-account-get') })),
        'ValidationException',
        constraint(text),
      )
    }
  })

  it('reports an unknown ReturnConsumedCapacity ahead of the account', async () => {
    const other = inAnotherAccount(await tableArn())
    const pk = 'arn-other-account-capacity'
    track(pk)

    for (const send of [
      () => ddb.send(new GetItemCommand({ TableName: other, Key: key(pk), ...BOGUS_CAPACITY })),
      () => ddb.send(new PutItemCommand({ TableName: other, Item: key(pk), ...BOGUS_CAPACITY })),
      () =>
        ddb.send(
          new UpdateItemCommand({ TableName: other, Key: key(pk), UpdateExpression: 'SET v = :v', ...values, ...BOGUS_CAPACITY }),
        ),
      () => ddb.send(new DeleteItemCommand({ TableName: other, Key: key(pk), ...BOGUS_CAPACITY })),
      () => ddb.send(new QueryCommand({ TableName: other, KeyConditionExpression: 'pk = :v', ...values, ...BOGUS_CAPACITY })),
      () => ddb.send(new ScanCommand({ TableName: other, ...BOGUS_CAPACITY })),
    ]) {
      await expectDynamoError(send, 'ValidationException', CAPACITY_ENUM)
    }

    expect(await read(NAME, pk)).toBeUndefined()
  })

  it('reports an expression that does not parse, or a missing key condition, ahead of the account', async () => {
    const other = inAnotherAccount(await tableArn())
    const pk = 'arn-other-account-expression'
    track(pk)

    await expectDynamoError(
      () => ddb.send(new GetItemCommand({ TableName: other, Key: key(pk), ProjectionExpression: 'a,,b' })),
      'ValidationException',
      /Invalid ProjectionExpression: Syntax error; token: ",", near: ",,b"$/,
    )
    await expectDynamoError(
      () => ddb.send(new PutItemCommand({ TableName: other, Item: key(pk), ConditionExpression: 'a = = b' })),
      'ValidationException',
      /Invalid ConditionExpression: Syntax error; token: "=", near: "= = b"$/,
    )
    await expectDynamoError(
      () => ddb.send(new UpdateItemCommand({ TableName: other, Key: key(pk), UpdateExpression: 'SET v = = :v', ...values })),
      'ValidationException',
      /Invalid UpdateExpression: Syntax error; token: "=", near: "= = :v"$/,
    )
    await expectDynamoError(
      () => ddb.send(new UpdateItemCommand({ TableName: other, Key: key(pk), UpdateExpression: 'SET v = :missing' })),
      'ValidationException',
      /Invalid UpdateExpression: An expression attribute value used in expression is not defined; attribute value: :missing$/,
    )
    await expectDynamoError(
      () => ddb.send(new ScanCommand({ TableName: other, FilterExpression: 'a = = b' })),
      'ValidationException',
      /Invalid FilterExpression: Syntax error; token: "=", near: "= = b"$/,
    )
    await expectDynamoError(
      () => ddb.send(new QueryCommand({ TableName: other })),
      'ValidationException',
      /^Either the KeyConditions or KeyConditionExpression parameter must be specified in the request\.$/,
    )

    expect(await read(NAME, pk)).toBeUndefined()
  })

  it('does not reach a fault that needs the key schema of the table', async () => {
    const other = inAnotherAccount(await tableArn())

    // On the caller's own table each of these is a ValidationException about
    // the key. Here the table is never read, so its schema is never consulted.
    for (const send of [
      () => ddb.send(new GetItemCommand({ TableName: other, Key: {} })),
      () => ddb.send(new GetItemCommand({ TableName: other, Key: { nope: S('x') } })),
      () => ddb.send(new GetItemCommand({ TableName: other, Key: key('') })),
      () => ddb.send(new PutItemCommand({ TableName: other, Item: { nope: S('x') } })),
      () => ddb.send(new UpdateItemCommand({ TableName: other, Key: {}, UpdateExpression: 'SET v = :v', ...values })),
      () =>
        ddb.send(
          new UpdateItemCommand({ TableName: other, Key: key('arn-other-account-get'), UpdateExpression: 'SET pk = :v', ...values }),
        ),
      () => ddb.send(new DeleteItemCommand({ TableName: other, Key: {} })),
      () => ddb.send(new QueryCommand({ TableName: other, KeyConditionExpression: 'nope = :v', ...values })),
    ]) {
      await expectDynamoError(send, 'AccessDeniedException')
    }
  })
})

describe('Table ARN as TableName - another account, batch operations', { tags: ['batch', 'data-plane', 'negative-path'] }, () => {
  afterAll(() => cleanupItems(NAME, keys))

  const put = (pk: string) => ({ PutRequest: { Item: key(pk) } })
  const manyKeys = (n: number): Item[] => Array.from({ length: n }, (_, i) => key(`arn-other-account-many-${i}`))

  it('BatchGetItem and BatchWriteItem answer AccessDeniedException, and write nothing', async () => {
    const other = inAnotherAccount(await tableArn())
    const pk = 'arn-other-account-batch'
    track(pk)

    await expectDynamoError(
      () => ddb.send(new BatchGetItemCommand({ RequestItems: { [other]: { Keys: [key(pk)] } } })),
      'AccessDeniedException',
    )
    await expectDynamoError(
      () => ddb.send(new BatchWriteItemCommand({ RequestItems: { [other]: [put(pk)] } })),
      'AccessDeniedException',
    )

    expect(await read(NAME, pk)).toBeUndefined()
  })

  it('BatchGetItem reports a fault the request shows by itself ahead of the account', async () => {
    const other = inAnotherAccount(await tableArn())
    const get = (request: { Keys: Item[]; ProjectionExpression?: string }, extra: object = {}) => () =>
      ddb.send(new BatchGetItemCommand({ RequestItems: { [other]: request }, ...extra }))

    await expectDynamoError(get({ Keys: [key('a')] }, BOGUS_CAPACITY), 'ValidationException', CAPACITY_ENUM)
    await expectDynamoError(
      get({ Keys: [key('a'), key('a')] }),
      'ValidationException',
      /^Provided list of item keys contains duplicates$/,
    )
    await expectDynamoError(
      get({ Keys: [key('a')], ProjectionExpression: 'a,,b' }),
      'ValidationException',
      /^Invalid ProjectionExpression: Syntax error; token: ",", near: ",,b"$/,
    )
    // A constraint on the Keys list names the list by the ARN the request used.
    await expectDynamoError(
      get({ Keys: manyKeys(101) }),
      'ValidationException',
      `1 validation error detected: Value at 'RequestItems.${other}.member.Keys' failed to satisfy constraint: Member must have length less than or equal to 100`,
    )
    await expectDynamoError(
      get({ Keys: [] }),
      'ValidationException',
      `1 validation error detected: Value at 'RequestItems.${other}.member.Keys' failed to satisfy constraint: Member must have length greater than or equal to 1`,
    )

    // A key of the wrong type needs the table's schema, and is not reached.
    await expectDynamoError(get({ Keys: [{ pk: { N: '1' } }] }), 'AccessDeniedException')
  })

  it('BatchWriteItem reports an unknown ReturnConsumedCapacity ahead of the account', async (ctx) => {
    // Split behaviour (registry row batch-write-item-another-account-capacity-enum): most regions
    // report the unknown value ahead of the account, and the rest answer
    // AccessDeniedException first. What the target returned is recorded for
    // per-region scoring, and eu-west-2's answer is pinned.
    const other = inAnotherAccount(await tableArn())
    const pk = 'arn-other-account-batch-write-capacity'
    track(pk)

    await expectDynamoError(
      () =>
        observeSplit(ctx.task, () =>
          ddb.send(new BatchWriteItemCommand({ RequestItems: { [other]: [put(pk)] }, ...BOGUS_CAPACITY })),
        ),
      'ValidationException',
      /^1 validation error detected: Value 'BOGUS' at 'returnConsumedCapacity' failed to satisfy constraint: Member must satisfy enum value set: \[INDEXES, TOTAL, NONE\]$/,
    )

    expect(await read(NAME, pk)).toBeUndefined()
  })

  it('BatchWriteItem reports an unknown ReturnItemCollectionMetrics ahead of the account', async (ctx) => {
    // Split behaviour (registry row batch-write-item-another-account-metrics-enum): most regions
    // report the unknown value ahead of the account, and the rest answer
    // AccessDeniedException first. What the target returned is recorded for
    // per-region scoring, and eu-west-2's answer is pinned.
    const other = inAnotherAccount(await tableArn())
    const pk = 'arn-other-account-batch-write-metrics'
    track(pk)

    await expectDynamoError(
      () =>
        observeSplit(ctx.task, () =>
          ddb.send(
            new BatchWriteItemCommand({
              RequestItems: { [other]: [put(pk)] },
              ReturnItemCollectionMetrics: 'BOGUS2' as any,
            }),
          ),
        ),
      'ValidationException',
      /^1 validation error detected: Value 'BOGUS2' at 'returnItemCollectionMetrics' failed to satisfy constraint: Member must satisfy enum value set: \[SIZE, NONE\]$/,
    )

    expect(await read(NAME, pk)).toBeUndefined()
  })

  it('BatchWriteItem checks the account ahead of a fault that needs the table', async () => {
    const other = inAnotherAccount(await tableArn())
    const pk = 'arn-other-account-batch-write'
    track(pk)
    const write = (requests: object[]) => () =>
      ddb.send(new BatchWriteItemCommand({ RequestItems: { [other]: requests as any } }))

    // On the caller's own table each of these is a ValidationException, which
    // needs the table's key schema, so is not reached.
    for (const send of [write([put(pk), put(pk)]), write([{ PutRequest: { Item: { nope: S('x') } } }])]) {
      await expectDynamoError(send, 'AccessDeniedException')
    }

    expect(await read(NAME, pk)).toBeUndefined()
  })

  it('refuses a request naming tables of two accounts, and writes to neither', async () => {
    const arn = await tableArn()
    const other = inAnotherAccount(arn)
    const another = inAnotherAccount(arn, 1)
    const pk = 'arn-other-account-mixed'
    track(pk)

    // The caller's own table beside another account's, then two other accounts.
    for (const beside of [NAME, another]) {
      await expectDynamoError(
        () =>
          ddb.send(new BatchGetItemCommand({ RequestItems: { [other]: { Keys: [key(pk)] }, [beside]: { Keys: [key(pk)] } } })),
        'ValidationException',
        SINGLE_ACCOUNT,
      )
      await expectDynamoError(
        () => ddb.send(new BatchWriteItemCommand({ RequestItems: { [other]: [put(pk)], [beside]: [put(pk)] } })),
        'ValidationException',
        SINGLE_ACCOUNT,
      )
    }

    expect(await read(NAME, pk)).toBeUndefined()
  })
})

describe('Table ARN as TableName - another account, transactions', { tags: ['transactions', 'data-plane', 'negative-path'] }, () => {
  skipUnlessSupported(probeTransactWrite)

  afterAll(() => cleanupItems(NAME, keys))

  const values = { ExpressionAttributeValues: { ':v': S('x') } }

  it('TransactWriteItems and TransactGetItems answer AccessDeniedException, not a cancellation', async () => {
    const other = inAnotherAccount(await tableArn())
    const pk = 'arn-other-account-tx'
    track(pk)

    for (const action of [
      { Put: { TableName: other, Item: key(pk) } },
      { Update: { TableName: other, Key: key(pk), UpdateExpression: 'SET v = :v', ...values } },
      { Delete: { TableName: other, Key: key(pk) } },
      { ConditionCheck: { TableName: other, Key: key(pk), ConditionExpression: 'attribute_exists(pk)' } },
    ]) {
      await expectDynamoError(
        () => ddb.send(new TransactWriteItemsCommand({ TransactItems: [action] })),
        'AccessDeniedException',
      )
    }
    await expectDynamoError(
      () => ddb.send(new TransactGetItemsCommand({ TransactItems: [{ Get: { TableName: other, Key: key(pk) } }] })),
      'AccessDeniedException',
    )

    expect(await read(NAME, pk)).toBeUndefined()
  })

  it('report a fault the request shows by itself ahead of the account, and never reach a key fault', async () => {
    const other = inAnotherAccount(await tableArn())
    const pk = 'arn-other-account-tx-fault'
    track(pk)
    const write = (TransactItems: object[], extra: object = {}) => () =>
      ddb.send(new TransactWriteItemsCommand({ TransactItems: TransactItems as any, ...extra }))

    await expectDynamoError(write([{ Put: { TableName: other, Item: key(pk) } }], BOGUS_CAPACITY), 'ValidationException', CAPACITY_ENUM)
    await expectDynamoError(
      () =>
        ddb.send(
          new TransactGetItemsCommand({ TransactItems: [{ Get: { TableName: other, Key: key(pk) } }], ...BOGUS_CAPACITY }),
        ),
      'ValidationException',
      CAPACITY_ENUM,
    )
    await expectDynamoError(
      write([{ Put: { TableName: other, Item: key(pk), ConditionExpression: 'a = = b' } }]),
      'ValidationException',
      /^Invalid ConditionExpression: Syntax error; token: "=", near: "= = b"$/,
    )

    // An item without its key, one item named twice and an empty key are each
    // a ValidationException on the caller's own table.
    await expectDynamoError(write([{ Put: { TableName: other, Item: { nope: S('x') } } }]), 'AccessDeniedException')
    await expectDynamoError(
      write([{ Put: { TableName: other, Item: key(pk) } }, { Delete: { TableName: other, Key: key(pk) } }]),
      'AccessDeniedException',
    )
    await expectDynamoError(
      () => ddb.send(new TransactGetItemsCommand({ TransactItems: [{ Get: { TableName: other, Key: {} } }] })),
      'AccessDeniedException',
    )

    expect(await read(NAME, pk)).toBeUndefined()
  })

  it('refuse a transaction naming tables of two accounts, and write to neither', async () => {
    const arn = await tableArn()
    const other = inAnotherAccount(arn)
    const another = inAnotherAccount(arn, 1)
    const pk = 'arn-other-account-tx-mixed'
    track(pk)

    // The caller's own table beside another account's, then two other accounts.
    for (const beside of [NAME, another]) {
      await expectDynamoError(
        () =>
          ddb.send(
            new TransactWriteItemsCommand({
              TransactItems: [
                { Put: { TableName: beside, Item: key(pk) } },
                { Put: { TableName: other, Item: key(`${pk}-2`) } },
              ],
            }),
          ),
        'ValidationException',
        SINGLE_ACCOUNT,
      )
      await expectDynamoError(
        () =>
          ddb.send(
            new TransactGetItemsCommand({
              TransactItems: [{ Get: { TableName: beside, Key: key(pk) } }, { Get: { TableName: other, Key: key(pk) } }],
            }),
          ),
        'ValidationException',
        SINGLE_ACCOUNT,
      )
    }

    expect(await read(NAME, pk)).toBeUndefined()
  })
})
