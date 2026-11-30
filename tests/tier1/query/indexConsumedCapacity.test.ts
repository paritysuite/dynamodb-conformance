import {
  CreateTableCommand,
  PutItemCommand,
  QueryCommand,
  type QueryCommandInput,
  type QueryCommandOutput,
} from '@aws-sdk/client-dynamodb'
import { ddb } from '../../../src/client.js'
import { IndeterminateError } from '../../../src/indeterminate.js'
import {
  declareTables,
  compositeIndexedTableDef,
  cleanupItems,
  waitForGsiConsistency,
  uniqueTableName,
  waitUntilActive,
  deleteTable,
  expectDynamoError,
} from '../../../src/helpers.js'

declareTables(compositeIndexedTableDef)

// ReturnConsumedCapacity: 'INDEXES' only has more to say than TOTAL when the read
// is actually served by a secondary index, so these query `gsi1` and assert the
// GlobalSecondaryIndexes arm itself. The base table's own consumption is reported
// separately under Table, and the aggregate is the sum of the two. The
// aggregate-only side of ConsumedCapacity lives in
// tests/tier1/getItem/consumedCapacity.test.ts and
// tests/tier1/putItem/consumedCapacity.test.ts.
describe('ConsumedCapacity — INDEXES on a secondary-index Query', { tags: ['query', 'data-plane', 'gsi', 'lsi'] }, () => {
  const item = {
    pk: { S: 'cc-idx-q-1' },
    sk: { S: 'a' },
    lsi1sk: { S: 'cc-idx-hash-1' },
    data: { S: 'indexed' },
  }

  beforeAll(async () => {
    await ddb.send(
      new PutItemCommand({ TableName: compositeIndexedTableDef.name, Item: item }),
    )
    // A GSI is written asynchronously; wait for the item to reach gsi1 so the
    // query below is genuinely served by the index.
    await waitForGsiConsistency({
      tableName: compositeIndexedTableDef.name,
      indexName: 'gsi1',
      partitionKey: { name: 'lsi1sk', value: item.lsi1sk },
      expectedCount: 1,
    })
  })

  afterAll(async () => {
    await cleanupItems(compositeIndexedTableDef.name, [{ pk: item.pk, sk: item.sk }])
  })

  it('Query with INDEXES returns per-index breakdown', async () => {
    const result = await ddb.send(
      new QueryCommand({
        TableName: compositeIndexedTableDef.name,
        IndexName: 'gsi1',
        KeyConditionExpression: '#h = :h',
        ExpressionAttributeNames: { '#h': 'lsi1sk' },
        ExpressionAttributeValues: { ':h': item.lsi1sk },
        ReturnConsumedCapacity: 'INDEXES',
      }),
    )

    // The item coming back is the evidence that gsi1 served the read.
    expect(result.Count).toBe(1)
    expect(result.ConsumedCapacity).toBeDefined()
    expect(result.ConsumedCapacity!.TableName).toBe(compositeIndexedTableDef.name)
    expect(typeof result.ConsumedCapacity!.CapacityUnits).toBe('number')
    expect(result.ConsumedCapacity!.Table).toBeDefined()
    expect(typeof result.ConsumedCapacity!.Table!.CapacityUnits).toBe('number')

    const gsis = result.ConsumedCapacity!.GlobalSecondaryIndexes
    expect(gsis).toBeDefined()
    expect(Object.keys(gsis!)).toContain('gsi1')
    expect(typeof gsis!.gsi1.CapacityUnits).toBe('number')
    expect(gsis!.gsi1.CapacityUnits).toBeGreaterThan(0)
  })

  it('Query with INDEXES returns per-index capacity breakdown', async () => {
    const result = await ddb.send(
      new QueryCommand({
        TableName: compositeIndexedTableDef.name,
        IndexName: 'gsi1',
        KeyConditionExpression: '#h = :h',
        ExpressionAttributeNames: { '#h': 'lsi1sk' },
        ExpressionAttributeValues: { ':h': item.lsi1sk },
        ReturnConsumedCapacity: 'INDEXES',
      }),
    )

    const cc = result.ConsumedCapacity!
    const indexUnits = cc.GlobalSecondaryIndexes!.gsi1.CapacityUnits!
    const tableUnits = cc.Table!.CapacityUnits!

    // The index carries the read; the aggregate is the table's share plus the
    // index's, which is what makes the breakdown a breakdown rather than a copy
    // of the total.
    expect(indexUnits).toBeGreaterThan(0)
    expect(typeof tableUnits).toBe('number')
    expect(cc.CapacityUnits).toBeCloseTo(tableUnits + indexUnits, 5)
  })
})

// What an index read costs depends on what the index holds, and the breakdown
// says which arm paid. Three items of 1,024, 5,120 and 9,216 bytes share one
// partition and one GSI key, 15,360 bytes in all:
//
// - A Query adds up the bytes it read and rounds to 4 KB once, so the base table
//   and an ALL-projection index each read four blocks. Rounding each item on its
//   own would make it six.
// - A KEYS_ONLY index holds 12 or 13 bytes an item, so it reads one block.
// - A local secondary index can fetch what it does not project from the base
//   table. That fetch is charged to the Table arm, and there each item is
//   rounded up on its own: 1 + 2 + 3 blocks.
//
// A strongly consistent read costs 1 unit a block and any other read half a
// unit, which is all a GSI offers. Figures measured against real DynamoDB in
// eu-west-2 and us-west-2 (2026-11-29).
//
// A table of its own, because compositeIndexedTableDef has no KEYS_ONLY index
// and its indexes all share one key attribute.
describe('ConsumedCapacity — an index read is billed on what the index holds', { tags: ['query', 'data-plane', 'gsi', 'lsi'] }, () => {
  const tableName = uniqueTableName('idx_rcu')

  // Fixed bytes of an item: pk 2 + 3, sk 2 + 1, gpk 3 + 2, lsk 3 + 1, and 7 for
  // the name of the payload.
  const FIXED_BYTES = 24
  const items = [1024, 5120, 9216].map((bytes, i) => ({
    pk: { S: 'idx' },
    sk: { S: String(i) },
    gpk: { S: 'g1' },
    lsk: { S: String(i) },
    payload: { S: 'x'.repeat(bytes - FIXED_BYTES) },
  }))

  // A second partition for the page-size cases at the end: 16 items of 77,824
  // bytes, 19 blocks each. Thirteen come to 1,011,712 bytes, 36,864 short of
  // 1 MB, and fourteen to 1,089,536, 40,960 past it. They carry no `gpk`, so
  // neither GSI holds them. They do carry `lsk`, which puts their keys in
  // `lsi-keys` and a full copy of each in `lsi-all`. Fixed bytes: pk 2 + 3,
  // sk 2 + 3, lsk 3 + 3, and 7 for the name of the payload.
  const BIG_BYTES = 77_824
  const bigItems = Array.from({ length: 16 }, (_, i) => {
    const k = `k${String(i + 1).padStart(2, '0')}`
    return { pk: { S: 'big' }, sk: { S: k }, lsk: { S: k }, payload: { S: 'x'.repeat(BIG_BYTES - 23) } }
  })

  beforeAll(async () => {
    await ddb.send(
      new CreateTableCommand({
        TableName: tableName,
        BillingMode: 'PAY_PER_REQUEST',
        AttributeDefinitions: [
          { AttributeName: 'pk', AttributeType: 'S' },
          { AttributeName: 'sk', AttributeType: 'S' },
          { AttributeName: 'gpk', AttributeType: 'S' },
          { AttributeName: 'lsk', AttributeType: 'S' },
        ],
        KeySchema: [
          { AttributeName: 'pk', KeyType: 'HASH' },
          { AttributeName: 'sk', KeyType: 'RANGE' },
        ],
        GlobalSecondaryIndexes: [
          {
            IndexName: 'gsi-all',
            KeySchema: [{ AttributeName: 'gpk', KeyType: 'HASH' }],
            Projection: { ProjectionType: 'ALL' },
          },
          {
            IndexName: 'gsi-keys',
            KeySchema: [{ AttributeName: 'gpk', KeyType: 'HASH' }],
            Projection: { ProjectionType: 'KEYS_ONLY' },
          },
        ],
        LocalSecondaryIndexes: [
          {
            IndexName: 'lsi-all',
            KeySchema: [
              { AttributeName: 'pk', KeyType: 'HASH' },
              { AttributeName: 'lsk', KeyType: 'RANGE' },
            ],
            Projection: { ProjectionType: 'ALL' },
          },
          {
            IndexName: 'lsi-keys',
            KeySchema: [
              { AttributeName: 'pk', KeyType: 'HASH' },
              { AttributeName: 'lsk', KeyType: 'RANGE' },
            ],
            Projection: { ProjectionType: 'KEYS_ONLY' },
          },
        ],
      }),
    )
    await waitUntilActive(tableName)
    for (const Item of [...items, ...bigItems]) await ddb.send(new PutItemCommand({ TableName: tableName, Item }))
  })

  afterAll(async () => {
    await deleteTable(tableName)
  })

  function query(extra: Partial<QueryCommandInput>): Promise<QueryCommandOutput> {
    return ddb.send(new QueryCommand({
      TableName: tableName,
      ReturnConsumedCapacity: 'INDEXES',
      ...extra,
    }))
  }

  const byPartition = (extra: Partial<QueryCommandInput> = {}) =>
    query({
      KeyConditionExpression: 'pk = :p',
      ExpressionAttributeValues: { ':p': { S: 'idx' } },
      ...extra,
    })

  const byGsiKey = (IndexName: string, extra: Partial<QueryCommandInput> = {}) =>
    query({
      IndexName,
      KeyConditionExpression: 'gpk = :g',
      ExpressionAttributeValues: { ':g': { S: 'g1' } },
      ...extra,
    })

  // A GSI is written after the table, and any read that is not strongly
  // consistent may reach a replica the writes have not reached yet. Either way
  // the read is billed for what it found, so it is repeated until it returns
  // all three items, or the `count` a Limit or a filter leaves it, and the
  // figure is taken from that response.
  async function settled(read: () => Promise<QueryCommandOutput>, count = 3): Promise<QueryCommandOutput> {
    const deadline = Date.now() + 30_000
    for (;;) {
      const res = await read()
      if (res.Count === count) return res
      if (Date.now() >= deadline) {
        throw new IndeterminateError(
          'read-settle-timeout',
          `Timeout waiting for a read of ${tableName} to return ${count} items; the last one returned ${res.Count}`,
        )
      }
      await new Promise((r) => setTimeout(r, 250))
    }
  }

  // ported from aws-emulator-evaluation-suite: dynamodb/query-indexes-capacity-sums-bytes-once-across-table-gsi-and-lsi
  it('the base table and the ALL-projection indexes each round 15,360 bytes to four blocks', { timeout: 60_000 }, async () => {
    const table = await byPartition({ ConsistentRead: true })
    expect(table.Count).toBe(3)
    expect(table.ConsumedCapacity?.CapacityUnits).toBe(4)
    expect(table.ConsumedCapacity?.Table).toEqual({ CapacityUnits: 4 })

    const lsi = await byPartition({ IndexName: 'lsi-all', ConsistentRead: true })
    expect(lsi.Count).toBe(3)
    expect(lsi.ConsumedCapacity?.CapacityUnits).toBe(4)
    expect(lsi.ConsumedCapacity?.LocalSecondaryIndexes).toEqual({ 'lsi-all': { CapacityUnits: 4 } })

    const lsiEventual = await settled(() => byPartition({ IndexName: 'lsi-all' }))
    expect(lsiEventual.ConsumedCapacity?.CapacityUnits).toBe(2)
    expect(lsiEventual.ConsumedCapacity?.LocalSecondaryIndexes).toEqual({ 'lsi-all': { CapacityUnits: 2 } })

    const gsi = await settled(() => byGsiKey('gsi-all'))
    expect(gsi.ConsumedCapacity?.CapacityUnits).toBe(2)
    expect(gsi.ConsumedCapacity?.GlobalSecondaryIndexes).toEqual({ 'gsi-all': { CapacityUnits: 2 } })
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/query-on-index-consumed-capacity-attributes-the-index
  it('a GSI read is charged to the index arm and reports the Table arm at 0', { timeout: 60_000 }, async () => {
    const res = await settled(() => byGsiKey('gsi-all'))
    expect(res.ConsumedCapacity).toEqual({
      TableName: tableName,
      CapacityUnits: 2,
      Table: { CapacityUnits: 0 },
      GlobalSecondaryIndexes: { 'gsi-all': { CapacityUnits: 2 } },
    })
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/consumed-capacity-indexes-breakdown
  it('TOTAL on the same GSI read carries the aggregate alone, and NONE carries nothing', { timeout: 60_000 }, async () => {
    const total = await settled(() => byGsiKey('gsi-all', { ReturnConsumedCapacity: 'TOTAL' }))
    expect(total.ConsumedCapacity).toEqual({ TableName: tableName, CapacityUnits: 2 })

    const none = await byGsiKey('gsi-all', { ReturnConsumedCapacity: 'NONE' })
    expect(none.ConsumedCapacity).toBeUndefined()
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/gsi-read-capacity-is-sized-by-the-projection-not-the-base-item
  it('a KEYS_ONLY GSI over the same items costs 0.5 where the ALL-projection one costs 2', { timeout: 60_000 }, async () => {
    const keysOnly = await settled(() => byGsiKey('gsi-keys'))
    expect(keysOnly.Items).toEqual(
      expect.arrayContaining(items.map((item) => ({ pk: item.pk, sk: item.sk, gpk: item.gpk }))),
    )
    expect(keysOnly.ConsumedCapacity).toEqual({
      TableName: tableName,
      CapacityUnits: 0.5,
      Table: { CapacityUnits: 0 },
      GlobalSecondaryIndexes: { 'gsi-keys': { CapacityUnits: 0.5 } },
    })

    const all = await settled(() => byGsiKey('gsi-all'))
    expect(all.ConsumedCapacity?.GlobalSecondaryIndexes).toEqual({ 'gsi-all': { CapacityUnits: 2 } })
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/query-select-count-with-indexes-capacity-under-the-1mb-limit-omits-lastevaluatedkey
  it('Select COUNT through a GSI costs what the full read costs and returns no LastEvaluatedKey', { timeout: 60_000 }, async () => {
    const counted = await settled(() => byGsiKey('gsi-all', { Select: 'COUNT' }))
    expect(counted.Items).toBeUndefined()
    expect(counted.LastEvaluatedKey).toBeUndefined()
    expect(counted.ConsumedCapacity?.CapacityUnits).toBe(2)
    expect(counted.ConsumedCapacity?.Table).toEqual({ CapacityUnits: 0 })
    expect(counted.ConsumedCapacity?.GlobalSecondaryIndexes).toEqual({ 'gsi-all': { CapacityUnits: 2 } })
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/lsi-non-projected-query-charges-base-item-on-top-of-the-keys-only-index-read
  it('a KEYS_ONLY LSI read naming an unprojected attribute adds each base item to the Table arm', async () => {
    // Left to its default, or asked only for what it projects, the index
    // answers alone: one block, and nothing from the table.
    const indexOnly = { TableName: tableName, CapacityUnits: 1, Table: { CapacityUnits: 0 }, LocalSecondaryIndexes: { 'lsi-keys': { CapacityUnits: 1 } } }
    const bare = await byPartition({ IndexName: 'lsi-keys', ConsistentRead: true })
    expect(bare.Count).toBe(3)
    expect(bare.ConsumedCapacity).toEqual(indexOnly)
    const projected = await byPartition({ IndexName: 'lsi-keys', ConsistentRead: true, ProjectionExpression: 'sk' })
    expect(projected.ConsumedCapacity).toEqual(indexOnly)

    // `payload` is not in the index, so each item is fetched from the table and
    // rounded up on its own: 1 + 2 + 3. The index arm is unchanged.
    const fetched = await byPartition({ IndexName: 'lsi-keys', ConsistentRead: true, ProjectionExpression: 'payload' })
    expect(fetched.Count).toBe(3)
    expect(fetched.ConsumedCapacity).toEqual({
      TableName: tableName,
      CapacityUnits: 7,
      Table: { CapacityUnits: 6 },
      LocalSecondaryIndexes: { 'lsi-keys': { CapacityUnits: 1 } },
    })
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/lsi-select-all-attributes-query-bills-base-table-per-item-across-multiple-items
  it('Select ALL_ATTRIBUTES on a KEYS_ONLY LSI bills the Table arm 6 strongly consistent and 3 otherwise', { timeout: 60_000 }, async () => {
    const strong = await byPartition({ IndexName: 'lsi-keys', ConsistentRead: true, Select: 'ALL_ATTRIBUTES' })
    expect(strong.Items).toEqual(items)
    expect(strong.ConsumedCapacity).toEqual({
      TableName: tableName,
      CapacityUnits: 7,
      Table: { CapacityUnits: 6 },
      LocalSecondaryIndexes: { 'lsi-keys': { CapacityUnits: 1 } },
    })

    const eventual = await settled(() => byPartition({ IndexName: 'lsi-keys', Select: 'ALL_ATTRIBUTES' }))
    expect(eventual.ConsumedCapacity).toEqual({
      TableName: tableName,
      CapacityUnits: 3.5,
      Table: { CapacityUnits: 3 },
      LocalSecondaryIndexes: { 'lsi-keys': { CapacityUnits: 0.5 } },
    })

    const total = await byPartition({
      IndexName: 'lsi-keys',
      ConsistentRead: true,
      Select: 'ALL_ATTRIBUTES',
      ReturnConsumedCapacity: 'TOTAL',
    })
    expect(total.ConsumedCapacity).toEqual({ TableName: tableName, CapacityUnits: 7 })
  })

  it('Limit 1 with ALL_ATTRIBUTES fetches, and bills, the one base item it returns', async () => {
    const res = await byPartition({ IndexName: 'lsi-keys', ConsistentRead: true, Select: 'ALL_ATTRIBUTES', Limit: 1 })
    // The first item in index order is the 1,024-byte one: a single block.
    expect(res.Items).toEqual([items[0]])
    expect(res.ConsumedCapacity).toEqual({
      TableName: tableName,
      CapacityUnits: 2,
      Table: { CapacityUnits: 1 },
      LocalSecondaryIndexes: { 'lsi-keys': { CapacityUnits: 1 } },
    })
  })

  // The rest of this describe was measured in eu-west-2 and us-west-2
  // (2026-11-30), with the same answer on every read.
  const lsiKeys = (extra: Partial<QueryCommandInput> = {}) => byPartition({ IndexName: 'lsi-keys', ...extra })
  const capacity = (total: number, table: number, index: number) => ({
    TableName: tableName,
    CapacityUnits: total,
    Table: { CapacityUnits: table },
    LocalSecondaryIndexes: { 'lsi-keys': { CapacityUnits: index } },
  })

  // The fetch is of the whole item, whichever of its attributes was named:
  // `gpk` is two bytes and costs what `payload` costs.
  it('naming one small unprojected attribute on a KEYS_ONLY LSI fetches, and bills, the whole of each item', async () => {
    const res = await lsiKeys({ ConsistentRead: true, ProjectionExpression: 'gpk' })
    expect(res.Items).toEqual(items.map(({ gpk }) => ({ gpk })))
    expect(res.ConsumedCapacity).toEqual(capacity(7, 6, 1))
  })

  it('Limit 2 on a fetching KEYS_ONLY LSI read bills the two items it fetched', { timeout: 60_000 }, async () => {
    const strong = await lsiKeys({ ConsistentRead: true, ProjectionExpression: 'payload', Limit: 2 })
    expect(strong.Items).toEqual(items.slice(0, 2).map(({ payload }) => ({ payload })))
    expect(strong.LastEvaluatedKey).toEqual({ pk: { S: 'idx' }, sk: { S: '1' }, lsk: { S: '1' } })
    // One block and two blocks from the table, and the one block of the index.
    expect(strong.ConsumedCapacity).toEqual(capacity(4, 3, 1))

    const eventual = await settled(() => lsiKeys({ ProjectionExpression: 'payload', Limit: 2 }), 2)
    expect(eventual.ConsumedCapacity).toEqual(capacity(2, 1.5, 0.5))
  })

  // A Query filters on what the index holds, and does not fetch an attribute
  // in order to filter on it, even when the same request fetches that
  // attribute to return it.
  it.each([
    ['with nothing else asked for', {}],
    ['with the attribute projected', { ProjectionExpression: 'payload' }],
    ['with Select ALL_ATTRIBUTES', { Select: 'ALL_ATTRIBUTES' }],
    ['with Select COUNT', { Select: 'COUNT' }],
  ] as const)('a FilterExpression on an unprojected attribute of a KEYS_ONLY LSI is refused %s', async (_label, extra) => {
    await expectDynamoError(
      () => lsiKeys({
        ...extra,
        ConsistentRead: true,
        FilterExpression: 'size(payload) > :n',
        ExpressionAttributeValues: { ':p': { S: 'idx' }, ':n': { N: '2000' } },
      }),
      'ValidationException',
    )
  })

  // A filter on a table key is one the index can answer. It runs after the
  // fetch: all three items are read and billed, and two are returned.
  it('a filter the index can answer does not reduce what a fetching read is billed', { timeout: 60_000 }, async () => {
    const filter = {
      FilterExpression: 'sk > :z',
      ExpressionAttributeValues: { ':p': { S: 'idx' }, ':z': { S: '0' } },
    }
    const strong = await lsiKeys({ ...filter, ConsistentRead: true, ProjectionExpression: 'payload' })
    expect(strong.Count).toBe(2)
    expect(strong.ScannedCount).toBe(3)
    expect(strong.Items).toEqual(items.slice(1).map(({ payload }) => ({ payload })))
    expect(strong.ConsumedCapacity).toEqual(capacity(7, 6, 1))

    const all = await lsiKeys({ ...filter, ConsistentRead: true, Select: 'ALL_ATTRIBUTES' })
    expect(all.Items).toEqual(items.slice(1))
    expect(all.ConsumedCapacity).toEqual(capacity(7, 6, 1))

    const total = await lsiKeys({ ...filter, ConsistentRead: true, ProjectionExpression: 'payload', ReturnConsumedCapacity: 'TOTAL' })
    expect(total.ConsumedCapacity).toEqual({ TableName: tableName, CapacityUnits: 7 })

    const eventual = await settled(() => lsiKeys({ ...filter, ProjectionExpression: 'payload' }), 2)
    expect(eventual.ScannedCount).toBe(3)
    expect(eventual.ConsumedCapacity).toEqual(capacity(3.5, 3, 0.5))

    // The same filter with nothing to fetch stays in the index.
    const unfetched = await lsiKeys({ ...filter, ConsistentRead: true })
    expect(unfetched.Count).toBe(2)
    expect(unfetched.ConsumedCapacity).toEqual(capacity(1, 0, 1))
  })

  // The 1 MB a page may hold is counted in what the read fetched, not in the
  // index entries it walked. The sixteen entries of the second partition are a
  // few hundred bytes of index; the items behind them are 1.2 MB.
  const bigPartition = (extra: Partial<QueryCommandInput> = {}) =>
    query({
      IndexName: 'lsi-keys',
      ConsistentRead: true,
      KeyConditionExpression: 'pk = :p',
      ExpressionAttributeValues: { ':p': { S: 'big' } },
      ...extra,
    })

  it('a KEYS_ONLY LSI read that fetches nothing returns sixteen large items on one page', async () => {
    const res = await bigPartition()
    expect(res.Items).toEqual(bigItems.map(({ pk, sk, lsk }) => ({ pk, sk, lsk })))
    expect(res.LastEvaluatedKey).toBeUndefined()
    expect(res.ConsumedCapacity).toEqual(capacity(1, 0, 1))
  })

  it.each([
    ['ProjectionExpression', { ProjectionExpression: 'payload' }],
    ['Select ALL_ATTRIBUTES', { Select: 'ALL_ATTRIBUTES' }],
  ] as const)('the same read fetching through %s ends its page on the item that crosses 1 MB', { timeout: 60_000 }, async (_label, extra) => {
    const first = await bigPartition(extra)
    expect(first.Count).toBe(14)
    expect(first.ScannedCount).toBe(14)
    expect(first.LastEvaluatedKey).toEqual({ pk: { S: 'big' }, sk: { S: 'k14' }, lsk: { S: 'k14' } })
    // Fourteen items of 19 blocks each from the table, and one block of index.
    expect(first.ConsumedCapacity).toEqual(capacity(267, 266, 1))

    const second = await bigPartition({ ...extra, ExclusiveStartKey: first.LastEvaluatedKey })
    expect(second.Count).toBe(2)
    expect(second.LastEvaluatedKey).toBeUndefined()
    expect(second.ConsumedCapacity).toEqual(capacity(39, 38, 1))
  })
})
