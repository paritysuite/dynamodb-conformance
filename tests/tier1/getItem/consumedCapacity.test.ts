import {
  PutItemCommand,
  GetItemCommand,
  DeleteItemCommand,
  UpdateItemCommand,
  QueryCommand,
  ScanCommand,
  BatchWriteItemCommand,
  type AttributeValue,
  type GetItemCommandInput,
  type GetItemCommandOutput,
} from '@aws-sdk/client-dynamodb'
import { ddb } from '../../../src/client.js'
import { IndeterminateError } from '../../../src/indeterminate.js'
import { declareTables, hashTableDef, compositeTableDef, cleanupItems } from '../../../src/helpers.js'

declareTables(hashTableDef, compositeTableDef)

describe('ConsumedCapacity across operations', { tags: ['get-item', 'data-plane'] }, () => {
  const hashKeys = [
    { pk: { S: 'cc-get-1' } },
    { pk: { S: 'cc-del-1' } },
    { pk: { S: 'cc-upd-1' } },
    { pk: { S: 'cc-scan-1' } },
    { pk: { S: 'cc-bw-1' } },
    { pk: { S: 'cc-bw-2' } },
  ]

  beforeAll(async () => {
    await Promise.all([
      ddb.send(
        new PutItemCommand({
          TableName: hashTableDef.name,
          Item: { pk: { S: 'cc-get-1' }, data: { S: 'getme' } },
        }),
      ),
      ddb.send(
        new PutItemCommand({
          TableName: hashTableDef.name,
          Item: { pk: { S: 'cc-del-1' }, data: { S: 'deleteme' } },
        }),
      ),
      ddb.send(
        new PutItemCommand({
          TableName: hashTableDef.name,
          Item: { pk: { S: 'cc-upd-1' }, data: { S: 'updateme' } },
        }),
      ),
      ddb.send(
        new PutItemCommand({
          TableName: hashTableDef.name,
          Item: { pk: { S: 'cc-scan-1' }, data: { S: 'scanme' } },
        }),
      ),
    ])
  })

  afterAll(async () => {
    await cleanupItems(hashTableDef.name, hashKeys)
  })

  it('GetItem with TOTAL returns ConsumedCapacity', async () => {
    const result = await ddb.send(
      new GetItemCommand({
        TableName: hashTableDef.name,
        Key: { pk: { S: 'cc-get-1' } },
        ConsistentRead: true,
        ReturnConsumedCapacity: 'TOTAL',
      }),
    )

    expect(result.ConsumedCapacity).toBeDefined()
    expect(result.ConsumedCapacity!.TableName).toBe(hashTableDef.name)
    expect(typeof result.ConsumedCapacity!.CapacityUnits).toBe('number')
    expect(result.ConsumedCapacity!.CapacityUnits).toBeGreaterThan(0)
  })

  it('DeleteItem with TOTAL returns ConsumedCapacity', async () => {
    const result = await ddb.send(
      new DeleteItemCommand({
        TableName: hashTableDef.name,
        Key: { pk: { S: 'cc-del-1' } },
        ReturnConsumedCapacity: 'TOTAL',
      }),
    )

    expect(result.ConsumedCapacity).toBeDefined()
    expect(result.ConsumedCapacity!.TableName).toBe(hashTableDef.name)
    expect(typeof result.ConsumedCapacity!.CapacityUnits).toBe('number')
    expect(result.ConsumedCapacity!.CapacityUnits).toBeGreaterThan(0)
  })

  it('UpdateItem with TOTAL returns ConsumedCapacity', async () => {
    const result = await ddb.send(
      new UpdateItemCommand({
        TableName: hashTableDef.name,
        Key: { pk: { S: 'cc-upd-1' } },
        UpdateExpression: 'SET #d = :v',
        ExpressionAttributeNames: { '#d': 'data' },
        ExpressionAttributeValues: { ':v': { S: 'updated' } },
        ReturnConsumedCapacity: 'TOTAL',
      }),
    )

    expect(result.ConsumedCapacity).toBeDefined()
    expect(result.ConsumedCapacity!.TableName).toBe(hashTableDef.name)
    expect(typeof result.ConsumedCapacity!.CapacityUnits).toBe('number')
    expect(result.ConsumedCapacity!.CapacityUnits).toBeGreaterThan(0)
  })

  it('Scan with TOTAL returns ConsumedCapacity', async () => {
    const result = await ddb.send(
      new ScanCommand({
        TableName: hashTableDef.name,
        ReturnConsumedCapacity: 'TOTAL',
      }),
    )

    expect(result.ConsumedCapacity).toBeDefined()
    expect(result.ConsumedCapacity!.TableName).toBe(hashTableDef.name)
    expect(typeof result.ConsumedCapacity!.CapacityUnits).toBe('number')
  })

  it('BatchWriteItem with TOTAL returns per-table ConsumedCapacity', async () => {
    const result = await ddb.send(
      new BatchWriteItemCommand({
        RequestItems: {
          [hashTableDef.name]: [
            {
              PutRequest: {
                Item: { pk: { S: 'cc-bw-1' }, data: { S: 'batch1' } },
              },
            },
            {
              PutRequest: {
                Item: { pk: { S: 'cc-bw-2' }, data: { S: 'batch2' } },
              },
            },
          ],
        },
        ReturnConsumedCapacity: 'TOTAL',
      }),
    )

    expect(result.ConsumedCapacity).toBeDefined()
    expect(result.ConsumedCapacity!.length).toBeGreaterThan(0)
    const tableCapacity = result.ConsumedCapacity!.find(
      (c) => c.TableName === hashTableDef.name,
    )
    expect(tableCapacity).toBeDefined()
    expect(typeof tableCapacity!.CapacityUnits).toBe('number')
    expect(tableCapacity!.CapacityUnits).toBeGreaterThan(0)
  })
})

// Real DynamoDB reports the ReadCapacityUnits / WriteCapacityUnits split only on
// transactional operations (TransactWriteItems, TransactGetItems, ExecuteTransaction —
// see tests/tier2/transactions and tests/tier2/partiql/executeTransaction). A plain
// single-item or single-table operation reports the aggregate CapacityUnits alone, with
// no read/write breakdown, under both TOTAL and INDEXES. This is the read/update/delete
// side; the PutItem side lives in tests/tier1/putItem/consumedCapacity.test.ts. Sibling
// to the transactional split coverage, which asserts the split's presence. Magnitudes
// characterised against real DynamoDB (eu-west-2). See #69.
describe('ConsumedCapacity — single-item ops report only the aggregate, no read/write split', { tags: ['get-item', 'data-plane'] }, () => {
  const present = { pk: { S: 'cc-split-present' } }
  const delKey = { pk: { S: 'cc-split-del' } }

  beforeAll(async () => {
    await Promise.all([
      ddb.send(new PutItemCommand({ TableName: hashTableDef.name, Item: { pk: present.pk, data: { S: 'x' } } })),
      ddb.send(new PutItemCommand({ TableName: hashTableDef.name, Item: { pk: delKey.pk, data: { S: 'x' } } })),
      ddb.send(new PutItemCommand({
        TableName: compositeTableDef.name,
        Item: { pk: { S: 'cc-split-q' }, sk: { S: 'a' }, data: { S: 'x' } },
      })),
    ])
  })

  afterAll(async () => {
    await cleanupItems(hashTableDef.name, [present, delKey])
    await cleanupItems(compositeTableDef.name, [{ pk: { S: 'cc-split-q' }, sk: { S: 'a' } }])
  })

  it('a strongly-consistent GetItem reports 1 CapacityUnit and no read/write split', async () => {
    const res = await ddb.send(new GetItemCommand({
      TableName: hashTableDef.name,
      Key: present,
      ConsistentRead: true,
      ReturnConsumedCapacity: 'TOTAL',
    }))
    expect(res.ConsumedCapacity!.CapacityUnits).toBe(1)
    expect(res.ConsumedCapacity!.ReadCapacityUnits).toBeUndefined()
    expect(res.ConsumedCapacity!.WriteCapacityUnits).toBeUndefined()
  })

  it('an eventually-consistent GetItem reports 0.5 CapacityUnits and no read/write split', async () => {
    const res = await ddb.send(new GetItemCommand({
      TableName: hashTableDef.name,
      Key: present,
      ReturnConsumedCapacity: 'TOTAL',
    }))
    // A half-unit eventually-consistent read is itself a conformance signal.
    expect(res.ConsumedCapacity!.CapacityUnits).toBe(0.5)
    expect(res.ConsumedCapacity!.ReadCapacityUnits).toBeUndefined()
    expect(res.ConsumedCapacity!.WriteCapacityUnits).toBeUndefined()
  })

  // INDEXES here is about the split, not about index coverage: this table carries
  // no secondary index, so the response has a Table arm and nothing else. The
  // per-index arm is asserted in tests/tier1/query/indexConsumedCapacity.test.ts.
  it('a Query under INDEXES omits the split at the top level and on Table', async () => {
    const res = await ddb.send(new QueryCommand({
      TableName: compositeTableDef.name,
      KeyConditionExpression: '#pk = :pk',
      ExpressionAttributeNames: { '#pk': 'pk' },
      ExpressionAttributeValues: { ':pk': { S: 'cc-split-q' } },
      ConsistentRead: true,
      ReturnConsumedCapacity: 'INDEXES',
    }))
    expect(res.ConsumedCapacity!.CapacityUnits).toBe(1)
    expect(res.ConsumedCapacity!.ReadCapacityUnits).toBeUndefined()
    expect(res.ConsumedCapacity!.Table!.CapacityUnits).toBe(1)
    expect(res.ConsumedCapacity!.Table!.ReadCapacityUnits).toBeUndefined()
  })

  it('an UpdateItem reports 1 CapacityUnit and no read/write split', async () => {
    const res = await ddb.send(new UpdateItemCommand({
      TableName: hashTableDef.name,
      Key: present,
      UpdateExpression: 'SET #d = :v',
      ExpressionAttributeNames: { '#d': 'data' },
      ExpressionAttributeValues: { ':v': { S: 'y' } },
      ReturnConsumedCapacity: 'TOTAL',
    }))
    expect(res.ConsumedCapacity!.CapacityUnits).toBe(1)
    expect(res.ConsumedCapacity!.WriteCapacityUnits).toBeUndefined()
    expect(res.ConsumedCapacity!.ReadCapacityUnits).toBeUndefined()
  })

  it('a DeleteItem reports 1 CapacityUnit and no read/write split', async () => {
    const res = await ddb.send(new DeleteItemCommand({
      TableName: hashTableDef.name,
      Key: delKey,
      ReturnConsumedCapacity: 'TOTAL',
    }))
    expect(res.ConsumedCapacity!.CapacityUnits).toBe(1)
    expect(res.ConsumedCapacity!.WriteCapacityUnits).toBeUndefined()
    expect(res.ConsumedCapacity!.ReadCapacityUnits).toBeUndefined()
  })
})

// Read capacity is the item's size rounded up to the next 4 KB: one unit a block
// when the read is strongly consistent and half a unit otherwise. The size is the
// stored item's, so a projection saves nothing, and a key that holds no item is
// charged the one-block minimum.
//
// Figures measured against real DynamoDB in eu-west-2 and us-west-2 (2026-11-29).
// The cases sized with a string filler were also measured on a provisioned
// table, with the same results.
describe('ConsumedCapacity — GetItem is billed in 4 KB steps', { tags: ['get-item', 'data-plane'] }, () => {
  /** An item of exactly `bytes`: the names `pk` and `d`, the key value and a filler. */
  function sizedItem(pk: string, bytes: number): Record<string, AttributeValue> {
    return { pk: { S: pk }, d: { S: 'x'.repeat(bytes - 'pk'.length - pk.length - 'd'.length) } }
  }

  // Everything but the filler comes to 50 bytes with an 11-character key. A
  // Number is 1 byte for every two significant digits plus 1, a Boolean or a
  // Null is 1, and a List or a Map is 3 plus 1 for each member on top of the
  // member itself (and, in a Map, the member's name):
  //   pk 2 + 11, n 1 + 2, b 1 + 4, bo 2 + 1, nu 2 + 1,
  //   l 1 + 3 + (1 + 2) + (1 + 2) + (1 + 1), m 1 + 3 + (1 + 1 + 1) + (1 + 1 + 1), f 1
  function mixedItem(pk: string, bytes: number): Record<string, AttributeValue> {
    return {
      pk: { S: pk },
      n: { N: '42' },
      b: { B: new Uint8Array([1, 2, 3, 4]) },
      bo: { BOOL: true },
      nu: { NULL: true },
      l: { L: [{ S: 'ab' }, { B: new Uint8Array([5, 6]) }, { BOOL: false }] },
      m: { M: { x: { S: 'y' }, z: { NULL: true } } },
      f: { S: 'x'.repeat(bytes - 50) },
    }
  }

  const items = [
    sizedItem('cc-read-1kb', 1024),
    sizedItem('cc-read-3kb', 3072),
    sizedItem('cc-read-5kb', 5120),
    sizedItem('cc-read-9kb', 9000),
    mixedItem('cc-read-m96', 4096),
    mixedItem('cc-read-m97', 4097),
  ]

  beforeAll(async () => {
    await Promise.all(
      items.map((Item) => ddb.send(new PutItemCommand({ TableName: hashTableDef.name, Item }))),
    )
  })

  afterAll(async () => {
    await cleanupItems(hashTableDef.name, items.map((item) => ({ pk: item.pk })))
  })

  function get(pk: string, extra: Partial<GetItemCommandInput> = {}): Promise<GetItemCommandOutput> {
    return ddb.send(new GetItemCommand({
      TableName: hashTableDef.name,
      Key: { pk: { S: pk } },
      ReturnConsumedCapacity: 'TOTAL',
      ...extra,
    }))
  }

  async function strongUnits(pk: string): Promise<number | undefined> {
    const res = await get(pk, { ConsistentRead: true })
    return res.ConsumedCapacity?.CapacityUnits
  }

  // An eventually consistent read that reaches a replica the write has not
  // reached yet is billed as a read of nothing. The read is repeated until it
  // returns the item, and the figure is taken from that response.
  async function eventualUnits(pk: string, extra: Partial<GetItemCommandInput> = {}): Promise<number | undefined> {
    const deadline = Date.now() + 15_000
    for (;;) {
      const res = await get(pk, extra)
      if (res.Item) return res.ConsumedCapacity?.CapacityUnits
      if (Date.now() >= deadline) {
        throw new IndeterminateError(
          'read-settle-timeout',
          `Timeout waiting for an eventually consistent GetItem to return ${pk}`,
        )
      }
      await new Promise((r) => setTimeout(r, 250))
    }
  }

  // ported from aws-emulator-evaluation-suite: dynamodb/consumed-capacity-rounds-reads-to-4kb-boundaries
  it('a 1 KB and a 3 KB item cost 1, a 5 KB item costs 2, and an eventually consistent read half', async () => {
    expect(await strongUnits('cc-read-1kb')).toBe(1)
    expect(await strongUnits('cc-read-3kb')).toBe(1)
    expect(await strongUnits('cc-read-5kb')).toBe(2)

    expect(await eventualUnits('cc-read-1kb')).toBe(0.5)
    expect(await eventualUnits('cc-read-3kb')).toBe(0.5)
    expect(await eventualUnits('cc-read-5kb')).toBe(1)
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/consumed-capacity-byte-exact-4096-boundary-with-mixed-type-item
  it('steps from 1 to 2 between 4,096 and 4,097 bytes of Number, Binary, Boolean, Null, List and Map members', async () => {
    expect(await strongUnits('cc-read-m96')).toBe(1)
    expect(await strongUnits('cc-read-m97')).toBe(2)

    expect(await eventualUnits('cc-read-m96')).toBe(0.5)
    expect(await eventualUnits('cc-read-m97')).toBe(1)
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/projection-expression-does-not-reduce-get-item-and-query-consumed-capacity
  it('a projection of the key alone costs what reading the whole 9,000-byte item costs', async () => {
    expect(await strongUnits('cc-read-9kb')).toBe(3)
    expect(await eventualUnits('cc-read-9kb')).toBe(1.5)

    // The projected response carries 13 bytes, which would cost 1 on its own.
    const projected = await get('cc-read-9kb', { ConsistentRead: true, ProjectionExpression: 'pk' })
    expect(projected.Item).toEqual({ pk: { S: 'cc-read-9kb' } })
    expect(projected.ConsumedCapacity?.CapacityUnits).toBe(3)
    expect(await eventualUnits('cc-read-9kb', { ProjectionExpression: 'pk' })).toBe(1.5)
  })

  it('a key that holds no item costs 1 strongly consistent and 0.5 otherwise', async () => {
    const strong = await get('cc-read-never-written', { ConsistentRead: true })
    expect(strong.Item).toBeUndefined()
    expect(strong.ConsumedCapacity?.CapacityUnits).toBe(1)

    const eventual = await get('cc-read-never-written')
    expect(eventual.Item).toBeUndefined()
    expect(eventual.ConsumedCapacity?.CapacityUnits).toBe(0.5)

    // Under INDEXES the Table arm carries the charge.
    const indexes = await get('cc-read-never-written', { ConsistentRead: true, ReturnConsumedCapacity: 'INDEXES' })
    expect(indexes.ConsumedCapacity?.TableName).toBe(hashTableDef.name)
    expect(indexes.ConsumedCapacity?.CapacityUnits).toBe(1)
    expect(indexes.ConsumedCapacity?.Table).toEqual({ CapacityUnits: 1 })
  })
})
