import {
  BatchGetItemCommand,
  PutItemCommand,
  type AttributeValue,
  type BatchGetItemCommandInput,
  type BatchGetItemCommandOutput,
  type ConsumedCapacity,
} from '@aws-sdk/client-dynamodb'
import { ddb } from '../../../src/client.js'
import { IndeterminateError } from '../../../src/indeterminate.js'
import { declareTables, hashTableDef, hashNTableDef, cleanupItems } from '../../../src/helpers.js'

declareTables(hashTableDef, hashNTableDef)

// BatchGetItem is billed as the GetItems it stands for. Each item is rounded up
// to its own 4 KB block before the blocks are added, so three 1,500-byte items
// cost 3 where their 4,500 bytes rounded once would cost 2. A key that holds no
// item is charged a block all the same. ConsumedCapacity is a list with one entry
// for each table in the request, and ConsistentRead, set table by table, decides
// whether that table's blocks cost 1 unit or half a unit.
//
// Figures measured against real DynamoDB in eu-west-2 and us-west-2 (2026-11-29).
describe('BatchGetItem — ConsumedCapacity', { tags: ['batch', 'data-plane'] }, () => {
  const HASH = hashTableDef.name
  const HASH_N = hashNTableDef.name

  /** An item of exactly `bytes`: the names `pk` and `d`, the key value and a filler. */
  function sizedItem(pk: string, bytes: number): Record<string, AttributeValue> {
    return { pk: { S: pk }, d: { S: 'x'.repeat(bytes - 'pk'.length - pk.length - 'd'.length) } }
  }
  const key = (pk: string) => ({ pk: { S: pk } })
  const numberKey = (pk: string) => ({ pk: { N: pk } })

  const small = ['cc-bget-a', 'cc-bget-b', 'cc-bget-c']
  const hashItems = [...small.map((pk) => sizedItem(pk, 1500)), sizedItem('cc-bget-5kb', 5000)]
  // The number-keyed items sit well inside a block, so the few bytes of the key
  // do not decide anything: about 6,000 bytes is two blocks, about 1,500 is one.
  const numberItems = [
    { pk: { N: '7700001' }, d: { S: 'x'.repeat(6000) } },
    { pk: { N: '7700002' }, d: { S: 'x'.repeat(1500) } },
    { pk: { N: '7700003' }, d: { S: 'x'.repeat(1500) } },
  ]

  beforeAll(async () => {
    await Promise.all([
      ...hashItems.map((Item) => ddb.send(new PutItemCommand({ TableName: HASH, Item }))),
      ...numberItems.map((Item) => ddb.send(new PutItemCommand({ TableName: HASH_N, Item }))),
    ])
  })

  afterAll(async () => {
    await cleanupItems(HASH, hashItems.map((item) => ({ pk: item.pk })))
    await cleanupItems(HASH_N, numberItems.map((item) => ({ pk: item.pk })))
  })

  async function batchGet(
    RequestItems: BatchGetItemCommandInput['RequestItems'],
    ReturnConsumedCapacity: 'TOTAL' | 'INDEXES' = 'TOTAL',
  ): Promise<BatchGetItemCommandOutput> {
    const res = await ddb.send(new BatchGetItemCommand({ RequestItems, ReturnConsumedCapacity }))
    // A figure only means something for a batch that was read in full.
    expect(res.UnprocessedKeys).toEqual({})
    return res
  }

  const returned = (res: BatchGetItemCommandOutput, table: string) => res.Responses?.[table]?.length ?? 0

  /** The entry for one table. The list is in no particular order. */
  function entryFor(res: BatchGetItemCommandOutput, table: string): ConsumedCapacity | undefined {
    return res.ConsumedCapacity?.find((entry) => entry.TableName === table)
  }

  // An eventually consistent read that reaches a replica the writes have not
  // reached yet is billed for a key that misses. The batch is repeated until it
  // returns every item, and the figure is taken from that response.
  async function settled(
    RequestItems: BatchGetItemCommandInput['RequestItems'],
    table: string,
    count: number,
  ): Promise<BatchGetItemCommandOutput> {
    const deadline = Date.now() + 15_000
    for (;;) {
      const res = await batchGet(RequestItems)
      if (returned(res, table) === count) return res
      if (Date.now() >= deadline) {
        throw new IndeterminateError(
          'read-settle-timeout',
          `Timeout waiting for an eventually consistent BatchGetItem to return ${count} items; the last returned ${returned(res, table)}`,
        )
      }
      await new Promise((r) => setTimeout(r, 250))
    }
  }

  // ported from aws-emulator-evaluation-suite: dynamodb/batch-get-item-rounds-each-item-to-4kb-before-summing
  it('three 1,500-byte items cost 3 strongly consistent, each rounded up on its own', async () => {
    const request = { [HASH]: { Keys: small.map(key), ConsistentRead: true } }

    const total = await batchGet(request)
    expect(returned(total, HASH)).toBe(3)
    expect(total.ConsumedCapacity).toEqual([{ TableName: HASH, CapacityUnits: 3 }])

    // INDEXES repeats the figure on the Table arm.
    const indexes = await batchGet(request, 'INDEXES')
    expect(indexes.ConsumedCapacity).toEqual([
      { TableName: HASH, CapacityUnits: 3, Table: { CapacityUnits: 3 } },
    ])
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/batch-get-item-rounds-each-item-to-4kb-before-summing
  it('the same three items cost 1.5 eventually consistent', async () => {
    const res = await settled({ [HASH]: { Keys: small.map(key) } }, HASH, 3)
    expect(res.ConsumedCapacity).toEqual([{ TableName: HASH, CapacityUnits: 1.5 }])
  })

  it('a 5,000-byte item costs 2 beside a 1,500-byte one, and a projection saves nothing', async () => {
    const Keys = [key('cc-bget-5kb'), key('cc-bget-a')]

    const whole = await batchGet({ [HASH]: { Keys, ConsistentRead: true } })
    expect(returned(whole, HASH)).toBe(2)
    expect(entryFor(whole, HASH)?.CapacityUnits).toBe(3)

    // The two projected items are a few bytes each, 2 units if they were what was billed.
    const projected = await batchGet({ [HASH]: { Keys, ConsistentRead: true, ProjectionExpression: 'pk' } })
    expect(projected.Responses?.[HASH]).toEqual(expect.arrayContaining(Keys))
    expect(entryFor(projected, HASH)?.CapacityUnits).toBe(3)
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/batch-get-item-consumed-capacity-itemizes-per-table-and-charges-absent-keys
  it('a key that misses is charged like one that hits: 1 strongly consistent, 0.5 otherwise', async () => {
    const alone = await batchGet({ [HASH]: { Keys: [key('cc-bget-missing-1')], ConsistentRead: true } })
    expect(returned(alone, HASH)).toBe(0)
    expect(entryFor(alone, HASH)?.CapacityUnits).toBe(1)

    const beside = await batchGet({
      [HASH]: { Keys: [key('cc-bget-a'), key('cc-bget-missing-1')], ConsistentRead: true },
    })
    expect(returned(beside, HASH)).toBe(1)
    expect(entryFor(beside, HASH)?.CapacityUnits).toBe(2)

    const eventual = await batchGet({
      [HASH]: { Keys: ['cc-bget-missing-1', 'cc-bget-missing-2', 'cc-bget-missing-3'].map(key) },
    })
    expect(returned(eventual, HASH)).toBe(0)
    expect(entryFor(eventual, HASH)?.CapacityUnits).toBe(1.5)
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/batch-get-item-consumed-capacity-itemizes-per-table-and-charges-absent-keys
  it('two tables come back as one entry each, with its own total', async () => {
    // One block from the first table. From the second, two blocks for the
    // 6,000-byte item and one for the key that misses.
    const request = {
      [HASH]: { Keys: [key('cc-bget-a')], ConsistentRead: true },
      [HASH_N]: { Keys: [numberKey('7700001'), numberKey('7700999')], ConsistentRead: true },
    }

    const total = await batchGet(request)
    expect(returned(total, HASH)).toBe(1)
    expect(returned(total, HASH_N)).toBe(1)
    expect(total.ConsumedCapacity).toHaveLength(2)
    expect(entryFor(total, HASH)).toEqual({ TableName: HASH, CapacityUnits: 1 })
    expect(entryFor(total, HASH_N)).toEqual({ TableName: HASH_N, CapacityUnits: 3 })

    const indexes = await batchGet(request, 'INDEXES')
    expect(indexes.ConsumedCapacity).toHaveLength(2)
    expect(entryFor(indexes, HASH)).toEqual({ TableName: HASH, CapacityUnits: 1, Table: { CapacityUnits: 1 } })
    expect(entryFor(indexes, HASH_N)).toEqual({ TableName: HASH_N, CapacityUnits: 3, Table: { CapacityUnits: 3 } })
  })

  it('ConsistentRead is set, and billed, table by table', async () => {
    const res = await settled(
      {
        [HASH]: { Keys: [key('cc-bget-a'), key('cc-bget-b')], ConsistentRead: true },
        [HASH_N]: { Keys: [numberKey('7700002'), numberKey('7700003')] },
      },
      HASH_N,
      2,
    )
    expect(returned(res, HASH)).toBe(2)
    expect(res.ConsumedCapacity).toHaveLength(2)
    expect(entryFor(res, HASH)?.CapacityUnits).toBe(2)
    expect(entryFor(res, HASH_N)?.CapacityUnits).toBe(1)
  })
})
