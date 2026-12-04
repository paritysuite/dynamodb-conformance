import {
  BatchWriteItemCommand,
  PutItemCommand,
  type AttributeValue,
  type BatchWriteItemCommandInput,
  type BatchWriteItemCommandOutput,
  type ConsumedCapacity,
  type WriteRequest,
} from '@aws-sdk/client-dynamodb'
import { ddb } from '../../../src/client.js'
import { declareTables, hashTableDef, hashNTableDef, cleanupItems } from '../../../src/helpers.js'

declareTables(hashTableDef, hashNTableDef)

// BatchWriteItem is billed as the PutItems and DeleteItems it stands for. Each
// request is rounded up to its own 1 KB before the units are added, a put that
// replaces an item is billed on the larger of the two images, and a delete is
// billed on the item it removes. ConsumedCapacity is a list with one entry for
// each table in the request.
//
// Figures measured against real DynamoDB in eu-west-2 and us-west-2 (2026-11-29).
// Every case starts from keys nothing has written to, because an earlier image
// would be billed too.
describe('BatchWriteItem — ConsumedCapacity', { tags: ['batch', 'data-plane'] }, () => {
  const HASH = hashTableDef.name
  const HASH_N = hashNTableDef.name
  const hashKeys: Record<string, AttributeValue>[] = []
  const numberKeys: Record<string, AttributeValue>[] = []
  let counter = 0

  /** A partition key no earlier case or attempt has written, always 11 characters. */
  function freshPk(): string {
    const pk = `cc-bwrt-${String(counter++).padStart(3, '0')}`
    hashKeys.push({ pk: { S: pk } })
    return pk
  }

  /** The same for the number-keyed table. */
  function freshNumber(): string {
    const pk = String(8800000 + counter++)
    numberKeys.push({ pk: { N: pk } })
    return pk
  }

  /** An item of exactly `bytes`: the names `pk` and `d`, the key value and a filler. */
  function sizedItem(pk: string, bytes: number): Record<string, AttributeValue> {
    return { pk: { S: pk }, d: { S: 'x'.repeat(bytes - 'pk'.length - pk.length - 'd'.length) } }
  }

  const put = (Item: Record<string, AttributeValue>): WriteRequest => ({ PutRequest: { Item } })
  const del = (Key: Record<string, AttributeValue>): WriteRequest => ({ DeleteRequest: { Key } })

  /** Write a `{pk, d}` item of exactly `bytes` ahead of the batch and return its key value. */
  async function seed(bytes: number): Promise<string> {
    const pk = freshPk()
    await ddb.send(new PutItemCommand({ TableName: HASH, Item: sizedItem(pk, bytes) }))
    return pk
  }

  async function batchWrite(
    RequestItems: BatchWriteItemCommandInput['RequestItems'],
    ReturnConsumedCapacity: 'TOTAL' | 'INDEXES' = 'TOTAL',
  ): Promise<BatchWriteItemCommandOutput> {
    const res = await ddb.send(new BatchWriteItemCommand({ RequestItems, ReturnConsumedCapacity }))
    // A figure only means something for a batch that was written in full.
    expect(res.UnprocessedItems).toEqual({})
    return res
  }

  /** The entry for one table. The list is in no particular order. */
  function entryFor(res: BatchWriteItemCommandOutput, table: string): ConsumedCapacity | undefined {
    return res.ConsumedCapacity?.find((entry) => entry.TableName === table)
  }

  afterAll(async () => {
    await cleanupItems(HASH, hashKeys)
    await cleanupItems(HASH_N, numberKeys)
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/batch-write-item-rounds-each-item-to-1kb-then-sums
  it('two 1,536-byte puts cost 4, each rounded up on its own', async () => {
    // Their 3,072 bytes rounded once would cost 3.
    const res = await batchWrite({
      [HASH]: [put(sizedItem(freshPk(), 1536)), put(sizedItem(freshPk(), 1536))],
    })
    expect(res.ConsumedCapacity).toEqual([{ TableName: HASH, CapacityUnits: 4 }])
  })

  it('a 1,024-byte put beside a 1,025-byte one costs 3', async () => {
    const res = await batchWrite(
      { [HASH]: [put(sizedItem(freshPk(), 1024)), put(sizedItem(freshPk(), 1025))] },
      'INDEXES',
    )
    expect(res.ConsumedCapacity).toEqual([
      { TableName: HASH, CapacityUnits: 3, Table: { CapacityUnits: 3 } },
    ])
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/batch-write-item-capacity-per-table-entries-include-delete-requests
  it('a DeleteRequest is billed on the item it removes, and 1 for a key that holds nothing', async () => {
    const pk = await seed(1536)
    const removing = await batchWrite({ [HASH]: [del({ pk: { S: pk } })] })
    expect(entryFor(removing, HASH)?.CapacityUnits).toBe(2)

    const nothingThere = await batchWrite({
      [HASH]: [del({ pk: { S: freshPk() } }), del({ pk: { S: freshPk() } })],
    })
    expect(entryFor(nothingThere, HASH)?.CapacityUnits).toBe(2)
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/batch-write-item-capacity-per-table-entries-include-delete-requests
  it('two tables come back as one entry each, summing its puts and its deletes', async () => {
    const large = await seed(4500)
    // Well inside its third 1 KB, so the few bytes of a number key decide nothing.
    const stored = freshNumber()
    await ddb.send(new PutItemCommand({
      TableName: HASH_N,
      Item: { pk: { N: stored }, d: { S: 'x'.repeat(2500) } },
    }))

    const res = await batchWrite(
      {
        // 2 for the put and 5 for the delete of the 4,500-byte item.
        [HASH]: [put(sizedItem(freshPk(), 1536)), del({ pk: { S: large } })],
        // 3 for the delete of the 2,500-byte item and 1 for the small put.
        [HASH_N]: [del({ pk: { N: stored } }), put({ pk: { N: freshNumber() }, d: { S: 'small' } })],
      },
      'INDEXES',
    )
    expect(res.ConsumedCapacity).toHaveLength(2)
    expect(entryFor(res, HASH)).toEqual({ TableName: HASH, CapacityUnits: 7, Table: { CapacityUnits: 7 } })
    expect(entryFor(res, HASH_N)).toEqual({ TableName: HASH_N, CapacityUnits: 4, Table: { CapacityUnits: 4 } })
  })

  it('a put that replaces a 3,000-byte item with a small one costs 3, and the same put again 1', async () => {
    const pk = await seed(3000)
    const replacing = await batchWrite({ [HASH]: [put(sizedItem(pk, 100))] })
    expect(entryFor(replacing, HASH)?.CapacityUnits).toBe(3)

    const again = await batchWrite({ [HASH]: [put(sizedItem(pk, 100))] })
    expect(entryFor(again, HASH)?.CapacityUnits).toBe(1)
  })
})
