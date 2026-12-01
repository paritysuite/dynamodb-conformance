import {
  BatchGetItemCommand,
  GetItemCommand,
  PutItemCommand,
  TransactGetItemsCommand,
  TransactWriteItemsCommand,
  type AttributeValue,
  type ConsumedCapacity,
  type TransactGetItem,
  type TransactWriteItem,
} from '@aws-sdk/client-dynamodb'
import { ddb } from '../../../src/client.js'
import { skipUnlessSupported } from '../../../src/infra.js'
import { IndeterminateError } from '../../../src/indeterminate.js'
import { declareTables, hashTableDef, hashNTableDef, cleanupItems } from '../../../src/helpers.js'

declareTables(hashTableDef, hashNTableDef)

const HASH = hashTableDef.name
const HASH_N = hashNTableDef.name

/** An item of exactly `bytes`: the names `pk` and `d`, the key value and a filler. */
function sizedItem(pk: string, bytes: number): Record<string, AttributeValue> {
  return { pk: { S: pk }, d: { S: 'x'.repeat(bytes - 'pk'.length - pk.length - 'd'.length) } }
}

/** The entry for one table. The list is in no particular order. */
function entryFor(entries: ConsumedCapacity[] | undefined, table: string): ConsumedCapacity | undefined {
  return entries?.find((entry) => entry.TableName === table)
}

// A transactional write costs twice the plain write of the same item. The
// doubling comes last: each item is first sized as PutItem, UpdateItem or
// DeleteItem would size it (rounded up to 1 KB, on the larger of the images
// before and after), and only then doubled. ConsumedCapacity is a list with one
// entry for each table, and each entry reports the figure a second time as
// WriteCapacityUnits.
//
// Figures measured against real DynamoDB in eu-west-2 and us-west-2 (2026-11-29).
// Every case starts from keys nothing has written to, because an earlier image
// would be billed too.
describe('TransactWriteItems - ConsumedCapacity arithmetic', { tags: ['transactions', 'data-plane'] }, () => {
  // An empty TransactItems is rejected by any target that implements the
  // operation, so this separates "not implemented" from "implemented".
  skipUnlessSupported(() => ddb.send(new TransactWriteItemsCommand({ TransactItems: [] })))

  const hashKeys: Record<string, AttributeValue>[] = []
  const numberKeys: Record<string, AttributeValue>[] = []
  let counter = 0

  /** A partition key no earlier case or attempt has written, always 11 characters. */
  function freshPk(): string {
    const pk = `cc-txwr-${String(counter++).padStart(3, '0')}`
    hashKeys.push({ pk: { S: pk } })
    return pk
  }

  /** The same for the number-keyed table. */
  function freshNumber(): string {
    const pk = String(9900000 + counter++)
    numberKeys.push({ pk: { N: pk } })
    return pk
  }

  /** Write a `{pk, d}` item of exactly `bytes` ahead of the transaction and return its key value. */
  async function seed(bytes: number): Promise<string> {
    const pk = freshPk()
    await ddb.send(new PutItemCommand({ TableName: HASH, Item: sizedItem(pk, bytes) }))
    return pk
  }

  async function transact(
    TransactItems: TransactWriteItem[],
    ReturnConsumedCapacity: 'TOTAL' | 'INDEXES' = 'TOTAL',
  ): Promise<ConsumedCapacity[] | undefined> {
    const res = await ddb.send(new TransactWriteItemsCommand({ TransactItems, ReturnConsumedCapacity }))
    return res.ConsumedCapacity
  }

  const putSized = (bytes: number): TransactWriteItem => ({
    Put: { TableName: HASH, Item: sizedItem(freshPk(), bytes) },
  })

  afterAll(async () => {
    await cleanupItems(HASH, hashKeys)
    await cleanupItems(HASH_N, numberKeys)
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/transact-write-items-consumes-twice-a-plain-write
  it('a Put costs twice the plain PutItem of the same size: 2 against 1 at 1,024 bytes, 4 against 2 at 1,025', async () => {
    async function plainUnits(bytes: number): Promise<number | undefined> {
      const res = await ddb.send(new PutItemCommand({
        TableName: HASH,
        Item: sizedItem(freshPk(), bytes),
        ReturnConsumedCapacity: 'TOTAL',
      }))
      return res.ConsumedCapacity?.CapacityUnits
    }

    expect(await transact([putSized(1024)])).toEqual([
      { TableName: HASH, CapacityUnits: 2, WriteCapacityUnits: 2 },
    ])
    expect(await plainUnits(1024)).toBe(1)

    expect(await transact([putSized(1025)])).toEqual([
      { TableName: HASH, CapacityUnits: 4, WriteCapacityUnits: 4 },
    ])
    expect(await plainUnits(1025)).toBe(2)
  })

  it('two 1,536-byte Puts cost 8, each rounded up to 1 KB before it is doubled', async () => {
    // Their 3,072 bytes rounded once and doubled would cost 6.
    const entries = await transact([putSized(1536), putSized(1536)])
    expect(entries).toEqual([{ TableName: HASH, CapacityUnits: 8, WriteCapacityUnits: 8 }])
  })

  it('two tables come back as one entry each, and INDEXES repeats each on its Table arm', async () => {
    const items = (): TransactWriteItem[] => [
      putSized(1536),
      { Put: { TableName: HASH_N, Item: { pk: { N: freshNumber() }, d: { S: 'small' } } } },
    ]

    const total = await transact(items())
    expect(total).toHaveLength(2)
    expect(entryFor(total, HASH)).toEqual({ TableName: HASH, CapacityUnits: 4, WriteCapacityUnits: 4 })
    expect(entryFor(total, HASH_N)).toEqual({ TableName: HASH_N, CapacityUnits: 2, WriteCapacityUnits: 2 })

    const indexes = await transact(items(), 'INDEXES')
    expect(indexes).toHaveLength(2)
    expect(entryFor(indexes, HASH)).toEqual({
      TableName: HASH,
      CapacityUnits: 4,
      WriteCapacityUnits: 4,
      Table: { CapacityUnits: 4, WriteCapacityUnits: 4 },
    })
    expect(entryFor(indexes, HASH_N)).toEqual({
      TableName: HASH_N,
      CapacityUnits: 2,
      WriteCapacityUnits: 2,
      Table: { CapacityUnits: 2, WriteCapacityUnits: 2 },
    })
  })

  it('a Delete costs twice the item it removes: 6 for 3,000 bytes, 2 for a key that holds nothing', async () => {
    const pk = await seed(3000)
    const removing = await transact([{ Delete: { TableName: HASH, Key: { pk: { S: pk } } } }])
    expect(entryFor(removing, HASH)?.CapacityUnits).toBe(6)

    const nothingThere = await transact([{ Delete: { TableName: HASH, Key: { pk: { S: freshPk() } } } }])
    expect(entryFor(nothingThere, HASH)?.CapacityUnits).toBe(2)
  })

  it('an Update that shrinks a 3,000-byte item costs 6, and the next small Update 2', async () => {
    const pk = await seed(3000)
    const shrink = (value: string): TransactWriteItem => ({
      Update: {
        TableName: HASH,
        Key: { pk: { S: pk } },
        UpdateExpression: 'SET d = :v',
        ExpressionAttributeValues: { ':v': { S: value } },
      },
    })
    expect(entryFor(await transact([shrink('small')]), HASH)?.CapacityUnits).toBe(6)
    expect(entryFor(await transact([shrink('still small')]), HASH)?.CapacityUnits).toBe(2)
  })

  it('a ConditionCheck costs twice the item it checks: 6 for 3,000 bytes', async () => {
    const pk = await seed(3000)
    // The check has a table to itself, so its entry is the check and nothing else.
    const entries = await transact([
      { ConditionCheck: { TableName: HASH, Key: { pk: { S: pk } }, ConditionExpression: 'attribute_exists(pk)' } },
      { Put: { TableName: HASH_N, Item: { pk: { N: freshNumber() }, d: { S: 'small' } } } },
    ])
    expect(entries).toHaveLength(2)
    expect(entryFor(entries, HASH)).toEqual({ TableName: HASH, CapacityUnits: 6, WriteCapacityUnits: 6 })
    expect(entryFor(entries, HASH_N)).toEqual({ TableName: HASH_N, CapacityUnits: 2, WriteCapacityUnits: 2 })
  })
})

// A transactional read costs twice the strongly consistent read of the same
// item, and again the doubling comes last: each item is rounded up to its own
// 4 KB block first. A key that holds no item is charged a block. ConsumedCapacity
// is a list with one entry for each table, and each entry reports the figure a
// second time as ReadCapacityUnits.
//
// Figures measured against real DynamoDB in eu-west-2 and us-west-2 (2026-11-29).
describe('TransactGetItems - ConsumedCapacity arithmetic', { tags: ['transactions', 'data-plane'] }, () => {
  const small = ['cc-txrd-a', 'cc-txrd-b', 'cc-txrd-c']
  const hashItems = [
    sizedItem('cc-txrd-4096', 4096),
    sizedItem('cc-txrd-4097', 4097),
    ...small.map((pk) => sizedItem(pk, 1500)),
  ]
  const numberItem = { pk: { N: '9911001' }, d: { S: 'small' } }

  beforeAll(async () => {
    await Promise.all([
      ...hashItems.map((Item) => ddb.send(new PutItemCommand({ TableName: HASH, Item }))),
      ddb.send(new PutItemCommand({ TableName: HASH_N, Item: numberItem })),
    ])
  })

  afterAll(async () => {
    await cleanupItems(HASH, hashItems.map((item) => ({ pk: item.pk })))
    await cleanupItems(HASH_N, [{ pk: numberItem.pk }])
  })

  const get = (pk: string): TransactGetItem => ({ Get: { TableName: HASH, Key: { pk: { S: pk } } } })

  async function transact(
    TransactItems: TransactGetItem[],
    ReturnConsumedCapacity: 'TOTAL' | 'INDEXES' = 'TOTAL',
  ): Promise<ConsumedCapacity[] | undefined> {
    const res = await ddb.send(new TransactGetItemsCommand({ TransactItems, ReturnConsumedCapacity }))
    return res.ConsumedCapacity
  }

  async function plainGet(pk: string) {
    const res = await ddb.send(new GetItemCommand({
      TableName: HASH,
      Key: { pk: { S: pk } },
      ConsistentRead: true,
      ReturnConsumedCapacity: 'TOTAL',
    }))
    return res.ConsumedCapacity
  }

  // ported from aws-emulator-evaluation-suite: dynamodb/transact-get-items-consumes-twice-a-strongly-consistent-read
  it('a Get costs twice the strongly consistent GetItem of the same item: 2 against 1 at 4,096 bytes, 4 against 2 at 4,097', async () => {
    expect(await transact([get('cc-txrd-4096')])).toEqual([
      { TableName: HASH, CapacityUnits: 2, ReadCapacityUnits: 2 },
    ])
    expect((await plainGet('cc-txrd-4096'))?.CapacityUnits).toBe(1)

    expect(await transact([get('cc-txrd-4097')])).toEqual([
      { TableName: HASH, CapacityUnits: 4, ReadCapacityUnits: 4 },
    ])
    expect((await plainGet('cc-txrd-4097'))?.CapacityUnits).toBe(2)
  })

  it('three 1,500-byte items cost 6, each rounded up to 4 KB before it is doubled', async () => {
    // Their 4,500 bytes rounded once and doubled would cost 4.
    const entries = await transact(small.map(get))
    expect(entries).toEqual([{ TableName: HASH, CapacityUnits: 6, ReadCapacityUnits: 6 }])
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/transact-get-items-reports-capacity-per-table-as-a-list
  it('two tables come back as a list with one entry each, where GetItem reports one object', async () => {
    // 4 for the 4,097-byte item and 2 for the key that holds nothing; 2 for the
    // small item in the second table.
    const entries = await transact([
      get('cc-txrd-4097'),
      get('cc-txrd-never-written'),
      { Get: { TableName: HASH_N, Key: { pk: numberItem.pk } } },
    ])
    expect(Array.isArray(entries)).toBe(true)
    expect(entries).toHaveLength(2)
    expect(entryFor(entries, HASH)).toEqual({ TableName: HASH, CapacityUnits: 6, ReadCapacityUnits: 6 })
    expect(entryFor(entries, HASH_N)).toEqual({ TableName: HASH_N, CapacityUnits: 2, ReadCapacityUnits: 2 })

    const plain = await plainGet('cc-txrd-4097')
    expect(Array.isArray(plain)).toBe(false)
    expect(plain).toEqual({ TableName: HASH, CapacityUnits: 2 })
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/transact-get-items-bills-missing-items-and-reports-indexes-capacity
  it('INDEXES repeats the read units on the Table arm, with no write units and no index map', async () => {
    const entries = await transact([get('cc-txrd-4097'), get('cc-txrd-never-written')], 'INDEXES')
    // toEqual admits no other member, so WriteCapacityUnits and the index maps
    // are pinned as absent.
    expect(entries).toEqual([
      {
        TableName: HASH,
        CapacityUnits: 6,
        ReadCapacityUnits: 6,
        Table: { CapacityUnits: 6, ReadCapacityUnits: 6 },
      },
    ])
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/transactional-read-costs-double-a-strongly-consistent-read
  it('the same two keys cost 1 by eventually consistent BatchGetItem, 2 strongly consistent and 4 by TransactGetItems', async () => {
    const pks = ['cc-txrd-a', 'cc-txrd-b']
    const Keys = pks.map((pk) => ({ pk: { S: pk } }))

    async function batchGet(ConsistentRead: boolean) {
      // An eventually consistent read may reach a replica the writes have not
      // reached yet. It is repeated until both items come back, so all three
      // figures are for reads that returned the same two items.
      const deadline = Date.now() + 15_000
      for (;;) {
        const res = await ddb.send(new BatchGetItemCommand({
          RequestItems: { [HASH]: { Keys, ConsistentRead } },
          ReturnConsumedCapacity: 'TOTAL',
        }))
        if (res.Responses?.[HASH]?.length === 2) return res
        if (ConsistentRead) return res
        if (Date.now() >= deadline) {
          throw new IndeterminateError(
            'read-settle-timeout',
            'Timeout waiting for an eventually consistent BatchGetItem to return both items',
          )
        }
        await new Promise((r) => setTimeout(r, 250))
      }
    }

    const eventual = await batchGet(false)
    expect(eventual.UnprocessedKeys).toEqual({})
    expect(entryFor(eventual.ConsumedCapacity, HASH)?.CapacityUnits).toBe(1)

    const strong = await batchGet(true)
    expect(strong.UnprocessedKeys).toEqual({})
    expect(strong.Responses?.[HASH]).toHaveLength(2)
    expect(entryFor(strong.ConsumedCapacity, HASH)?.CapacityUnits).toBe(2)

    expect(entryFor(await transact(pks.map(get)), HASH)?.CapacityUnits).toBe(4)
  })
})
