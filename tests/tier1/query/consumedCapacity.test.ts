import { QueryCommand, PutItemCommand } from '@aws-sdk/client-dynamodb'
import type { AttributeValue, QueryCommandInput, QueryCommandOutput } from '@aws-sdk/client-dynamodb'
import { ddb } from '../../../src/client.js'
import { IndeterminateError } from '../../../src/indeterminate.js'
import { declareTables, compositeTableDef, cleanupItems } from '../../../src/helpers.js'

declareTables(compositeTableDef)

const TABLE = compositeTableDef.name
const PK = 'query-cc'
const keysToClean: Record<string, AttributeValue>[] = []

// The Query half of the same rule as tests/tier1/scan/consumedCapacity.test.ts.
// A Query is bounded by its key condition, so what is measured here is that the
// filter and the projection, which are not key conditions, move nothing.
describe('ConsumedCapacity — a Query is sized before the filter and the projection', { tags: ['query', 'data-plane'] }, () => {
  beforeAll(async () => {
    for (let i = 0; i < 6; i++) {
      const key = { pk: { S: PK }, sk: { S: `s${i}` } }
      keysToClean.push(key)
      await ddb.send(new PutItemCommand({
        TableName: TABLE,
        Item: { ...key, keep: { S: i === 0 ? 'yes' : 'no' }, filler: { S: 'x'.repeat(200) } },
      }))
    }
  })

  afterAll(async () => {
    await cleanupItems(TABLE, keysToClean)
  })

  async function queryUnits(extra: Record<string, unknown> = {}) {
    const { ExpressionAttributeValues: extraValues, ...rest } = extra
    const res = await ddb.send(new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: 'pk = :p',
      ReturnConsumedCapacity: 'TOTAL',
      ...rest,
      // Merged last, and after the spread, so a caller adding a filter value
      // does not drop the key condition's own.
      ExpressionAttributeValues: {
        ':p': { S: PK },
        ...((extraValues as Record<string, AttributeValue>) ?? {}),
      },
    }))
    return { units: res.ConsumedCapacity?.CapacityUnits ?? 0, count: res.Count ?? 0 }
  }

  it('a filter matching one row costs what the unfiltered query costs', async () => {
    const plain = await queryUnits()
    const filtered = await queryUnits({
      FilterExpression: 'keep = :k',
      ExpressionAttributeValues: { ':k': { S: 'yes' } },
    })
    expect(plain.count).toBe(6)
    expect(filtered.count).toBe(1)
    expect(filtered.units).toBe(plain.units)
  })

  it('a filter matching nothing costs the same again', async () => {
    const plain = await queryUnits()
    const empty = await queryUnits({
      FilterExpression: 'keep = :k',
      ExpressionAttributeValues: { ':k': { S: 'no-such-value' } },
    })
    expect(empty.count).toBe(0)
    expect(empty.units).toBe(plain.units)
  })

  it('projecting the sort key alone costs what selecting everything costs', async () => {
    const plain = await queryUnits()
    const projected = await queryUnits({ ProjectionExpression: 'sk' })
    expect(projected.units).toBe(plain.units)
  })
})

// A Query adds up the bytes of every item it reads and rounds that total up to
// the next 4 KB once: one unit a block when the read is strongly consistent and
// half a unit otherwise. It does not round each item up on its way past. A read
// that finds nothing is still charged the one-block minimum.
//
// Each partition holds five items of about 820 bytes, sized so the two rules
// give different answers. Measured against real DynamoDB in eu-west-2 and
// us-west-2 (2026-11-29), where an on-demand and a provisioned table follow the
// same rule.
describe('ConsumedCapacity — a Query rounds the bytes it read to 4 KB once', { tags: ['query', 'data-plane'] }, () => {
  // Both partition keys are 13 characters, so an item's fixed bytes are the same
  // in each: pk 2 + 13, sk 2 + 2, and 1 for the name of the filler.
  const EXACT = 'query-cc-4096'
  const ONE_OVER = 'query-cc-4097'
  const FIXED_BYTES = 20

  function partition(pk: string, sizes: number[]): Record<string, AttributeValue>[] {
    return sizes.map((bytes, i) => ({
      pk: { S: pk },
      sk: { S: `s${i}` },
      d: { S: 'x'.repeat(bytes - FIXED_BYTES) },
    }))
  }

  const items = [
    ...partition(EXACT, [820, 819, 819, 819, 819]),
    ...partition(ONE_OVER, [820, 820, 819, 819, 819]),
  ]

  beforeAll(async () => {
    for (const Item of items) await ddb.send(new PutItemCommand({ TableName: TABLE, Item }))
  })

  afterAll(async () => {
    await cleanupItems(TABLE, items.map((item) => ({ pk: item.pk, sk: item.sk })))
  })

  function query(pk: string, extra: Partial<QueryCommandInput> = {}): Promise<QueryCommandOutput> {
    return ddb.send(new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: 'pk = :p',
      ExpressionAttributeValues: { ':p': { S: pk } },
      ReturnConsumedCapacity: 'TOTAL',
      ...extra,
    }))
  }

  // An eventually consistent read that reaches a replica the writes have not
  // reached yet is billed for what that replica held. The read is repeated until
  // it returns all five items, and the figure is taken from that response.
  async function eventual(pk: string): Promise<QueryCommandOutput> {
    const deadline = Date.now() + 15_000
    for (;;) {
      const res = await query(pk)
      if (res.Count === 5) return res
      if (Date.now() >= deadline) {
        throw new IndeterminateError(
          'read-settle-timeout',
          `Timeout waiting for an eventually consistent Query to return the five items of ${pk}`,
        )
      }
      await new Promise((r) => setTimeout(r, 250))
    }
  }

  // ported from aws-emulator-evaluation-suite: dynamodb/query-indexes-capacity-sums-bytes-once-across-table-gsi-and-lsi
  it('five items summing 4,096 bytes cost 1 strongly consistent, not 1 each', async () => {
    const strong = await query(EXACT, { ConsistentRead: true, ReturnConsumedCapacity: 'INDEXES' })
    expect(strong.Count).toBe(5)
    expect(strong.ConsumedCapacity?.TableName).toBe(TABLE)
    expect(strong.ConsumedCapacity?.CapacityUnits).toBe(1)
    expect(strong.ConsumedCapacity?.Table).toEqual({ CapacityUnits: 1 })

    expect((await eventual(EXACT)).ConsumedCapacity?.CapacityUnits).toBe(0.5)
  })

  it('one more byte across the partition costs 2, and 1 eventually consistent', async () => {
    const strong = await query(ONE_OVER, { ConsistentRead: true })
    expect(strong.Count).toBe(5)
    expect(strong.ConsumedCapacity?.CapacityUnits).toBe(2)

    expect((await eventual(ONE_OVER)).ConsumedCapacity?.CapacityUnits).toBe(1)
  })

  // The fixture of the describe above cannot show this: its six rows fit one
  // block however little of them is returned. Here the projected rows come to
  // 20 bytes and a count carries no rows at all, and both still cost 2.
  // ported from aws-emulator-evaluation-suite: dynamodb/projection-expression-does-not-reduce-get-item-and-query-consumed-capacity
  it('neither a projection nor Select COUNT brings a two-block read under 2', async () => {
    const projected = await query(ONE_OVER, { ConsistentRead: true, ProjectionExpression: 'sk' })
    expect(projected.Items).toEqual([0, 1, 2, 3, 4].map((i) => ({ sk: { S: `s${i}` } })))
    expect(projected.ConsumedCapacity?.CapacityUnits).toBe(2)

    const counted = await query(ONE_OVER, { ConsistentRead: true, Select: 'COUNT' })
    expect(counted.Count).toBe(5)
    expect(counted.Items).toBeUndefined()
    expect(counted.ConsumedCapacity?.CapacityUnits).toBe(2)
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/query-matching-nothing-still-consumes-read-capacity
  it('a key condition matching no item costs 1 strongly consistent and 0.5 otherwise', async () => {
    const strong = await query('query-cc-no-such-partition', { ConsistentRead: true })
    expect(strong.Count).toBe(0)
    expect(strong.ConsumedCapacity?.CapacityUnits).toBe(1)

    const eventuallyConsistent = await query('query-cc-no-such-partition')
    expect(eventuallyConsistent.Count).toBe(0)
    expect(eventuallyConsistent.ConsumedCapacity?.CapacityUnits).toBe(0.5)

    // A sort-key range holding nothing, in a partition that holds 4,097 bytes.
    const emptyRange = await query(ONE_OVER, {
      ConsistentRead: true,
      KeyConditionExpression: 'pk = :p AND sk > :s',
      ExpressionAttributeValues: { ':p': { S: ONE_OVER }, ':s': { S: 'zz' } },
    })
    expect(emptyRange.Count).toBe(0)
    expect(emptyRange.ConsumedCapacity?.CapacityUnits).toBe(1)
  })
})
