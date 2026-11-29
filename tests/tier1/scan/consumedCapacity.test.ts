import { ScanCommand, PutItemCommand } from '@aws-sdk/client-dynamodb'
import type { AttributeValue, ScanCommandOutput } from '@aws-sdk/client-dynamodb'
import { ddb } from '../../../src/client.js'
import { IndeterminateError } from '../../../src/indeterminate.js'
import { declareTables, compositeTableDef, cleanupItems } from '../../../src/helpers.js'

declareTables(compositeTableDef)

const TABLE = compositeTableDef.name
const PK = 'scan-cc'
const keysToClean: Record<string, AttributeValue>[] = []

// DynamoDB sizes a read before the WHERE clause and before the projection, so a
// filter that discards most rows saves nothing and a narrow projection saves
// nothing either. An engine summing the rows it is about to hand back reports a
// smaller figure and looks cheaper than it is.
//
// Every assertion compares two figures measured against the same table moments
// apart, rather than pinning a byte count, so it survives an unrelated change to
// the fixture. The suite runs single-fork and sequential, so nothing writes
// between the two reads of a pair.
describe('ConsumedCapacity — a Scan is sized before the filter and the projection', { tags: ['scan', 'data-plane'] }, () => {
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

  async function scanUnits(extra: Record<string, unknown> = {}) {
    const res = await ddb.send(new ScanCommand({
      TableName: TABLE, ReturnConsumedCapacity: 'TOTAL', ...extra,
    }))
    return { units: res.ConsumedCapacity?.CapacityUnits ?? 0, count: res.Count ?? 0 }
  }

  it('a filter matching one row costs what the unfiltered scan costs', async () => {
    const plain = await scanUnits()
    const filtered = await scanUnits({
      FilterExpression: 'keep = :k',
      ExpressionAttributeValues: { ':k': { S: 'yes' } },
    })
    expect(filtered.count).toBeLessThan(plain.count)
    expect(filtered.units).toBe(plain.units)
  })

  it('a filter matching nothing costs the same again', async () => {
    const plain = await scanUnits()
    const empty = await scanUnits({
      FilterExpression: 'keep = :k',
      ExpressionAttributeValues: { ':k': { S: 'no-such-value' } },
    })
    expect(empty.count).toBe(0)
    expect(empty.units).toBe(plain.units)
  })

  it('a narrow projection costs what selecting everything costs', async () => {
    const plain = await scanUnits()
    const projected = await scanUnits({ ProjectionExpression: 'pk' })
    expect(projected.units).toBe(plain.units)
  })

  it('a filter and a projection together still cost the same', async () => {
    const plain = await scanUnits()
    const both = await scanUnits({
      ProjectionExpression: 'pk',
      FilterExpression: 'keep = :k',
      ExpressionAttributeValues: { ':k': { S: 'yes' } },
    })
    expect(both.units).toBe(plain.units)
  })
})

// A strongly consistent Scan costs one unit for every 4 KB it reads and any
// other Scan half a unit, so the same pass over the same table costs exactly
// twice as much with ConsistentRead. Measured against real DynamoDB in eu-west-2
// and us-west-2 (2026-11-29), on on-demand and provisioned tables alike.
//
// The figure itself depends on everything the shared table holds, so the two
// are compared with each other instead of being pinned. The fixture is 5,000
// bytes, so the consistent pass reads at least two blocks and the two figures
// cannot both sit at a minimum.
describe('ConsumedCapacity — a strongly consistent Scan costs twice an eventually consistent one', { tags: ['scan', 'data-plane'] }, () => {
  const keys = [0, 1, 2, 3, 4].map((i) => ({ pk: { S: 'scan-cc-strong' }, sk: { S: `s${i}` } }))

  beforeAll(async () => {
    for (const key of keys) {
      await ddb.send(new PutItemCommand({
        TableName: TABLE,
        Item: { ...key, filler: { S: 'x'.repeat(1000 - 26) } },
      }))
    }
  })

  afterAll(async () => {
    await cleanupItems(TABLE, keys)
  })

  it('ConsistentRead doubles the charge for the same pass', async () => {
    const strong = await ddb.send(new ScanCommand({
      TableName: TABLE, ConsistentRead: true, ReturnConsumedCapacity: 'TOTAL',
    }))
    expect(strong.LastEvaluatedKey).toBeUndefined()
    const strongUnits = strong.ConsumedCapacity?.CapacityUnits ?? 0
    expect(strongUnits).toBeGreaterThanOrEqual(2)

    // An eventually consistent Scan that reaches a replica the fixture has not
    // reached yet reads fewer bytes. It is repeated until it counts what the
    // strongly consistent one counted, and the figure is taken from that response.
    const deadline = Date.now() + 15_000
    let eventual: ScanCommandOutput
    for (;;) {
      eventual = await ddb.send(new ScanCommand({ TableName: TABLE, ReturnConsumedCapacity: 'TOTAL' }))
      if (eventual.Count === strong.Count) break
      if (Date.now() >= deadline) {
        throw new IndeterminateError(
          'read-settle-timeout',
          `Timeout waiting for an eventually consistent Scan to count the ${strong.Count} items the consistent one did; the last counted ${eventual.Count}`,
        )
      }
      await new Promise((r) => setTimeout(r, 250))
    }
    expect(eventual.ConsumedCapacity?.CapacityUnits).toBe(strongUnits / 2)
  })

  it('INDEXES on a table with no secondary index puts the whole charge on the Table arm', async () => {
    const res = await ddb.send(new ScanCommand({
      TableName: TABLE, ConsistentRead: true, ReturnConsumedCapacity: 'INDEXES',
    }))
    const cc = res.ConsumedCapacity!
    expect(cc.TableName).toBe(TABLE)
    expect(cc.CapacityUnits).toBeGreaterThanOrEqual(2)
    expect(cc.Table).toEqual({ CapacityUnits: cc.CapacityUnits })
    expect(cc.GlobalSecondaryIndexes).toBeUndefined()
    expect(cc.LocalSecondaryIndexes).toBeUndefined()
  })
})
