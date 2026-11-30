import { randomUUID } from 'node:crypto'
import {
  GetItemCommand,
  TransactWriteItemsCommand,
  type AttributeValue,
  type TransactWriteItemsCommandOutput,
} from '@aws-sdk/client-dynamodb'
import { ddb } from '../../../src/client.js'
import { skipUnlessSupported } from '../../../src/infra.js'
import { compositeIndexedTableDef, cleanupItems, expectDynamoError, declareTables } from '../../../src/helpers.js'

declareTables(compositeIndexedTableDef)

const TABLE = compositeIndexedTableDef.name

const MISMATCH = /^Specified idempotent token was used with different request parameters within the idempotency window$/

type Key = Record<string, AttributeValue>

// A TransactWriteItems sent again under the same ClientRequestToken is not
// carried out a second time. DynamoDB reads back what the first request wrote
// and answers from that, and the reply is built for the replay, not copied
// from the first response. These tests need a table with indexes to show it:
// the first response reports the index writes, and the item collection that
// ReturnItemCollectionMetrics describes only exists where there is a local
// secondary index.
//
// Every case writes with ADD, so a replay leaves the counter at 1 and a second
// application would leave it at 2.
//
// Captured in eu-west-2 and us-west-2, 2026-11-30.
describe('TransactWriteItems - ClientRequestToken replays on a table with indexes', { tags: ['transactions', 'data-plane', 'gsi', 'lsi'] }, () => {
  // An empty TransactItems is rejected by any target that implements the
  // operation, so this separates "not implemented" from "implemented".
  skipUnlessSupported(() => ddb.send(new TransactWriteItemsCommand({ TransactItems: [] })))

  const keys: Key[] = []
  let attempt = 0

  /** A key no earlier case or attempt has written, so the ADD always starts from nothing. */
  function freshKey(label: string): Key {
    const key = { pk: { S: `crt-idx-${label}-${attempt++}` }, sk: { S: 'x' } }
    keys.push(key)
    return key
  }

  afterAll(() => cleanupItems(TABLE, keys))

  /**
   * A sender for one transaction under one token: an ADD of 1 that also sets
   * `lsi1sk`, the key of the indexes `lsi1` and `gsi1`, so the write reaches
   * both. The options are the only thing that differs between its sends.
   */
  function transaction(key: Key) {
    const token = randomUUID()
    return (options: { ReturnConsumedCapacity?: 'INDEXES' | 'TOTAL'; ReturnItemCollectionMetrics?: 'SIZE' | 'NONE' } = {}) =>
      ddb.send(
        new TransactWriteItemsCommand({
          ClientRequestToken: token,
          ...options,
          TransactItems: [
            {
              Update: {
                TableName: TABLE,
                Key: key,
                UpdateExpression: 'SET lsi1sk = :l ADD n :one',
                ExpressionAttributeValues: { ':l': key.pk, ':one': { N: '1' } },
              },
            },
          ],
        }),
      )
  }

  async function counter(key: Key): Promise<string | undefined> {
    const res = await ddb.send(new GetItemCommand({ TableName: TABLE, Key: key, ConsistentRead: true }))
    return res.Item?.n?.N
  }

  // The first request writes the item and an entry in each of two indexes: 2
  // units for the transactional write to the table and 1 for each index. The
  // replay reads the item back, which costs 2 read units on the table and
  // touches no index, so its INDEXES breakdown has a Table line and nothing else.
  it('an exact INDEXES replay reports a read of the table and no index lines', async () => {
    const key = freshKey('indexes')
    const send = transaction(key)

    const first = await send({ ReturnConsumedCapacity: 'INDEXES' })
    const replay = await send({ ReturnConsumedCapacity: 'INDEXES' })

    expect(first.ConsumedCapacity).toEqual([
      {
        TableName: TABLE,
        CapacityUnits: 4,
        WriteCapacityUnits: 4,
        Table: { CapacityUnits: 2, WriteCapacityUnits: 2 },
        LocalSecondaryIndexes: { lsi1: { CapacityUnits: 1, WriteCapacityUnits: 1 } },
        GlobalSecondaryIndexes: { gsi1: { CapacityUnits: 1, WriteCapacityUnits: 1 } },
      },
    ])
    expect(replay.ConsumedCapacity).toEqual([
      {
        TableName: TABLE,
        CapacityUnits: 2,
        ReadCapacityUnits: 2,
        Table: { CapacityUnits: 2, ReadCapacityUnits: 2 },
      },
    ])
    expect(await counter(key)).toBe('1')
  })

  // The same under TOTAL: 4 write units first, index writes included, then 2
  // read units for the replay.
  it('an exact TOTAL replay reports the read of the item, without the index writes', async () => {
    const key = freshKey('total')
    const send = transaction(key)

    const first = await send({ ReturnConsumedCapacity: 'TOTAL' })
    const replay = await send({ ReturnConsumedCapacity: 'TOTAL' })

    expect(first.ConsumedCapacity).toEqual([{ TableName: TABLE, CapacityUnits: 4, WriteCapacityUnits: 4 }])
    expect(replay.ConsumedCapacity).toEqual([{ TableName: TABLE, CapacityUnits: 2, ReadCapacityUnits: 2 }])
    expect(await counter(key)).toBe('1')
  })

  /** The item collection a response reports for the table, as partition key values. */
  const collections = (res: TransactWriteItemsCommandOutput) =>
    (res.ItemCollectionMetrics?.[TABLE] ?? []).map((metrics) => metrics.ItemCollectionKey)

  it('an exact replay with ReturnItemCollectionMetrics SIZE reports the item collection again', async () => {
    const key = freshKey('size')
    const send = transaction(key)

    const first = await send({ ReturnItemCollectionMetrics: 'SIZE' })
    const replay = await send({ ReturnItemCollectionMetrics: 'SIZE' })

    expect(collections(first)).toEqual([{ pk: key.pk }])
    expect(collections(replay)).toEqual([{ pk: key.pk }])
    expect(replay.ItemCollectionMetrics?.[TABLE]?.[0]?.SizeEstimateRangeGB).toHaveLength(2)
    expect(await counter(key)).toBe('1')
  })

  // ReturnItemCollectionMetrics is part of what the token is tied to. Leaving
  // the member out is the same request as sending NONE; SIZE is a different one.
  type Metrics = 'SIZE' | 'NONE' | 'absent'
  const metrics = (setting: Metrics) => (setting === 'absent' ? {} : { ReturnItemCollectionMetrics: setting })

  it.each<[Metrics, Metrics]>([
    ['SIZE', 'NONE'],
    ['SIZE', 'absent'],
    ['NONE', 'SIZE'],
    ['absent', 'SIZE'],
  ])('refuses a replay whose ReturnItemCollectionMetrics changes from %s to %s', async (from, to) => {
    const key = freshKey(`icm-${from}-${to}`)
    const send = transaction(key)

    const first = await send(metrics(from))
    await expectDynamoError(() => send(metrics(to)), 'IdempotentParameterMismatchException', MISMATCH)
    // The refusal leaves the token where it was: the first request, sent again,
    // is still answered as a replay.
    const again = await send(metrics(from))

    const reported = from === 'SIZE' ? [{ pk: key.pk }] : []
    expect(collections(first)).toEqual(reported)
    expect(collections(again)).toEqual(reported)
    expect(await counter(key)).toBe('1')
  })

  it.each<[Metrics, Metrics]>([
    ['NONE', 'absent'],
    ['absent', 'NONE'],
  ])('accepts a replay whose ReturnItemCollectionMetrics changes from %s to %s', async (from, to) => {
    const key = freshKey(`icm-${from}-${to}`)
    const send = transaction(key)

    const first = await send(metrics(from))
    const replay = await send(metrics(to))

    expect(first.ItemCollectionMetrics).toBeUndefined()
    expect(replay.ItemCollectionMetrics).toBeUndefined()
    expect(await counter(key)).toBe('1')
  })
})
