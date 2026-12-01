import {
  CreateTableCommand,
  PutItemCommand,
  ScanCommand,
  type ScanCommandInput,
  type ScanCommandOutput,
} from '@aws-sdk/client-dynamodb'
import { ddb } from '../../../src/client.js'
import { IndeterminateError } from '../../../src/indeterminate.js'
import {
  compositeIndexedTableDef,
  cleanupItems,
  declareTables,
  uniqueTableName,
  waitUntilActive,
  deleteTable,
} from '../../../src/helpers.js'

declareTables(compositeIndexedTableDef)

describe('Scan — LSI', { tags: ['scan', 'data-plane', 'gsi', 'lsi'] }, () => {
  const items = [
    {
      pk: { S: 'scan-lsi-1' },
      sk: { S: 'a' },
      lsi1sk: { S: 'sort-a' },
      lsi2sk: { S: 'r-a' },
      data: { S: 'val1' },
    },
    {
      pk: { S: 'scan-lsi-1' },
      sk: { S: 'b' },
      lsi1sk: { S: 'sort-b' },
      lsi2sk: { S: 'r-b' },
      data: { S: 'val2' },
    },
    {
      pk: { S: 'scan-lsi-2' },
      sk: { S: 'a' },
      lsi1sk: { S: 'sort-c' },
      lsi2sk: { S: 'r-c' },
      data: { S: 'val3' },
    },
  ]

  beforeAll(async () => {
    await Promise.all(
      items.map((item) =>
        ddb.send(
          new PutItemCommand({ TableName: compositeIndexedTableDef.name, Item: item }),
        ),
      ),
    )
  })

  afterAll(async () => {
    await cleanupItems(
      compositeIndexedTableDef.name,
      items.map((item) => ({ pk: item.pk, sk: item.sk })),
    )
  })

  it('scans an LSI and returns items', async () => {
    const result = await ddb.send(
      new ScanCommand({
        TableName: compositeIndexedTableDef.name,
        IndexName: 'lsi1',
        FilterExpression: 'begins_with(pk, :prefix)',
        ExpressionAttributeValues: { ':prefix': { S: 'scan-lsi-' } },
        ConsistentRead: true,
      }),
    )

    expect(result.Items!.length).toBe(3)
    // lsi1 has ALL projection, so all attributes should be present
    for (const item of result.Items!) {
      expect(item.pk).toBeDefined()
      expect(item.sk).toBeDefined()
      expect(item.lsi1sk).toBeDefined()
      expect(item.data).toBeDefined()
    }
  })

  it('scans an LSI with FilterExpression', async () => {
    const result = await ddb.send(
      new ScanCommand({
        TableName: compositeIndexedTableDef.name,
        IndexName: 'lsi1',
        FilterExpression: 'pk = :pk AND #d = :data',
        ExpressionAttributeNames: { '#d': 'data' },
        ExpressionAttributeValues: {
          ':pk': { S: 'scan-lsi-1' },
          ':data': { S: 'val1' },
        },
        ConsistentRead: true,
      }),
    )

    expect(result.Items).toHaveLength(1)
    expect(result.Items![0].lsi1sk?.S).toBe('sort-a')
    expect(result.ScannedCount!).toBeGreaterThanOrEqual(result.Count!)
  })

  it('supports ConsistentRead on LSI scan', async () => {
    const result = await ddb.send(
      new ScanCommand({
        TableName: compositeIndexedTableDef.name,
        IndexName: 'lsi2',
        FilterExpression: 'begins_with(pk, :prefix)',
        ExpressionAttributeValues: { ':prefix': { S: 'scan-lsi-' } },
        ConsistentRead: true,
      }),
    )

    expect(result.Items!.length).toBe(3)
    // lsi2 has INCLUDE projection with nonKeyAttributes ['lsi1sk']
    for (const item of result.Items!) {
      expect(item.pk).toBeDefined()
      expect(item.sk).toBeDefined()
      expect(item.lsi2sk).toBeDefined()
      expect(item.lsi1sk).toBeDefined()
      // 'data' is NOT in the INCLUDE list
      expect(item.data).toBeUndefined()
    }
  })

  it('sparse LSI: an item missing the LSI sort key is not scanned', async () => {
    // Has the base keys but not the LSI sort key (lsi1sk).
    const noLsiSkItem = { pk: { S: 'scan-lsi-sparse' }, sk: { S: 'x' } }
    await ddb.send(
      new PutItemCommand({
        TableName: compositeIndexedTableDef.name,
        Item: noLsiSkItem,
      }),
    )

    // Absent from an LSI scan...
    const lsiScan = await ddb.send(
      new ScanCommand({
        TableName: compositeIndexedTableDef.name,
        IndexName: 'lsi1',
        ConsistentRead: true,
      }),
    )
    expect(lsiScan.Items!.map((i) => i.pk?.S)).not.toContain('scan-lsi-sparse')

    // ...but present in a base-table scan.
    const baseScan = await ddb.send(
      new ScanCommand({
        TableName: compositeIndexedTableDef.name,
        ConsistentRead: true,
        FilterExpression: 'pk = :p',
        ExpressionAttributeValues: { ':p': { S: 'scan-lsi-sparse' } },
      }),
    )
    expect(baseScan.Items!.map((i) => i.pk?.S)).toContain('scan-lsi-sparse')

    await cleanupItems(compositeIndexedTableDef.name, [
      { pk: noLsiSkItem.pk, sk: noLsiSkItem.sk },
    ])
  })
})

// A Scan of a local secondary index can return attributes the index does not
// project. It fetches each item from the base table to do it, and that fetch
// shows in three places: the Table arm of ConsumedCapacity, what a
// FilterExpression can see, and where a page ends. Measured in eu-west-2 and
// us-west-2 (2026-11-30), with the same answer on every read.
//
// Capacity:
// - Read for what it holds, the index is charged alone and the Table arm is 0.
// - A fetch adds each base item to the Table arm, rounded up to 4 KB on its
//   own: 1 + 2 + 3 blocks for the items of 1,024, 5,120 and 9,216 bytes here.
// - A Scan that runs to the end of the index costs more than the entries it
//   read. On the new on-demand table created here the whole index measured 4
//   on the index arm where a Limit that stops at the third entry measured 1,
//   and a fetching Scan measured 3 more on the Table arm than the 6 its three
//   items come to. That is what a table read as four parts would give, each
//   costing at least one block on every arm in use, three of them empty.
// - A strongly consistent read costs 1 unit a block and any other half a unit.
//
// A table of its own, because the figures count everything the table holds and
// because the page-size cases need a second, sparse index over large items.
describe('Scan — LSI: attributes fetched from the base table', { tags: ['scan', 'data-plane', 'gsi', 'lsi'] }, () => {
  const tableName = uniqueTableName('scan_lsi_fetch')

  // Fixed bytes of a small item: pk 2 + 3, sk 2 + 1, gpk 3 + 2, lsk 3 + 1, and
  // 7 for the name of the payload.
  const small = [1024, 5120, 9216].map((bytes, i) => ({
    pk: { S: 'idx' },
    sk: { S: String(i) },
    gpk: { S: 'g1' },
    lsk: { S: String(i) },
    payload: { S: 'x'.repeat(bytes - 24) },
  }))

  // Sixteen items of 77,824 bytes, in `big-keys` alone. Thirteen come to
  // 1,011,712 bytes, 36,864 short of 1 MB, and fourteen to 1,089,536, 40,960
  // past it. Fixed bytes: pk 2 + 3, sk 2 + 3, bsk 3 + 3, and 7 for the name of
  // the payload.
  const big = Array.from({ length: 16 }, (_, i) => {
    const k = `k${String(i + 1).padStart(2, '0')}`
    return { pk: { S: 'big' }, sk: { S: k }, bsk: { S: k }, payload: { S: 'x'.repeat(77_824 - 23) } }
  })

  beforeAll(async () => {
    await ddb.send(new CreateTableCommand({
      TableName: tableName,
      BillingMode: 'PAY_PER_REQUEST',
      AttributeDefinitions: [
        { AttributeName: 'pk', AttributeType: 'S' },
        { AttributeName: 'sk', AttributeType: 'S' },
        { AttributeName: 'lsk', AttributeType: 'S' },
        { AttributeName: 'bsk', AttributeType: 'S' },
      ],
      KeySchema: [
        { AttributeName: 'pk', KeyType: 'HASH' },
        { AttributeName: 'sk', KeyType: 'RANGE' },
      ],
      LocalSecondaryIndexes: [
        {
          IndexName: 'lsi-keys',
          KeySchema: [
            { AttributeName: 'pk', KeyType: 'HASH' },
            { AttributeName: 'lsk', KeyType: 'RANGE' },
          ],
          Projection: { ProjectionType: 'KEYS_ONLY' },
        },
        {
          IndexName: 'big-keys',
          KeySchema: [
            { AttributeName: 'pk', KeyType: 'HASH' },
            { AttributeName: 'bsk', KeyType: 'RANGE' },
          ],
          Projection: { ProjectionType: 'KEYS_ONLY' },
        },
      ],
    }))
    await waitUntilActive(tableName)
    for (const Item of [...small, ...big]) await ddb.send(new PutItemCommand({ TableName: tableName, Item }))
  })

  afterAll(async () => {
    await deleteTable(tableName)
  })

  const scan = (IndexName: string, extra: Partial<ScanCommandInput> = {}): Promise<ScanCommandOutput> =>
    ddb.send(new ScanCommand({ TableName: tableName, IndexName, ReturnConsumedCapacity: 'INDEXES', ...extra }))

  const strong = (extra: Partial<ScanCommandInput> = {}) => scan('lsi-keys', { ConsistentRead: true, ...extra })

  // A read that is not strongly consistent may reach a replica the writes have
  // not reached yet, and is billed for what it found. It is repeated until it
  // has read `scanned` entries and the figure is taken from that response.
  async function eventual(extra: Partial<ScanCommandInput> = {}, scanned = 3): Promise<ScanCommandOutput> {
    const deadline = Date.now() + 30_000
    for (;;) {
      const res = await scan('lsi-keys', extra)
      if (res.ScannedCount === scanned) return res
      if (Date.now() >= deadline) {
        throw new IndeterminateError(
          'read-settle-timeout',
          `Timeout waiting for a Scan of ${tableName} to read ${scanned} index entries; the last one read ${res.ScannedCount}`,
        )
      }
      await new Promise((r) => setTimeout(r, 250))
    }
  }

  const capacity = (index: string, total: number, table: number, units: number) => ({
    TableName: tableName,
    CapacityUnits: total,
    Table: { CapacityUnits: table },
    LocalSecondaryIndexes: { [index]: { CapacityUnits: units } },
  })
  const keysOf = ({ pk, sk, lsk }: (typeof small)[number]) => ({ pk, sk, lsk })

  // ── ConsumedCapacity ─────────────────────────────────────────────────

  it.each([
    ['left to its default', {}],
    ['asked for a table key', { ProjectionExpression: 'sk' }],
    ['asked to count', { Select: 'COUNT' }],
  ] as const)('a Scan of a KEYS_ONLY LSI %s is charged to the index arm alone', { timeout: 60_000 }, async (_label, extra) => {
    const res = await strong(extra)
    expect(res.Count).toBe(3)
    expect(res.LastEvaluatedKey).toBeUndefined()
    expect(res.ConsumedCapacity).toEqual(capacity('lsi-keys', 4, 0, 4))

    expect((await eventual(extra)).ConsumedCapacity).toEqual(capacity('lsi-keys', 2, 0, 2))
  })

  it('the default Scan returns the index and table keys and nothing else', async () => {
    expect((await strong()).Items).toEqual(small.map(keysOf))
  })

  it.each([
    ['a large unprojected attribute', { ProjectionExpression: 'payload' }],
    ['a two-byte unprojected attribute', { ProjectionExpression: 'gpk' }],
    ['Select ALL_ATTRIBUTES', { Select: 'ALL_ATTRIBUTES' }],
  ] as const)('a Scan of a KEYS_ONLY LSI naming %s adds each base item to the Table arm', { timeout: 60_000 }, async (_label, extra) => {
    const res = await strong(extra)
    expect(res.Count).toBe(3)
    expect(res.LastEvaluatedKey).toBeUndefined()
    expect(res.ConsumedCapacity).toEqual(capacity('lsi-keys', 13, 9, 4))

    expect((await eventual(extra)).ConsumedCapacity).toEqual(capacity('lsi-keys', 6.5, 4.5, 2))
  })

  it('a fetching Scan returns the fetched attributes', async () => {
    expect((await strong({ ProjectionExpression: 'payload' })).Items).toEqual(small.map(({ payload }) => ({ payload })))
    expect((await strong({ Select: 'ALL_ATTRIBUTES' })).Items).toEqual(small)
  })

  it('TOTAL on a fetching Scan carries the aggregate alone', async () => {
    const res = await strong({ ProjectionExpression: 'payload', ReturnConsumedCapacity: 'TOTAL' })
    expect(res.ConsumedCapacity).toEqual({ TableName: tableName, CapacityUnits: 13 })
  })

  // A Limit that stops the Scan at an entry is charged the fetch and one block
  // of index, with none of the extra a Scan to the end carries.
  it.each([
    [1, capacity('lsi-keys', 2, 1, 1), capacity('lsi-keys', 1, 0.5, 0.5)],
    [2, capacity('lsi-keys', 4, 3, 1), capacity('lsi-keys', 2, 1.5, 0.5)],
    [3, capacity('lsi-keys', 7, 6, 1), capacity('lsi-keys', 3.5, 3, 0.5)],
  ])('Limit %i on a fetching Scan bills the items it fetched and one block of index', { timeout: 60_000 }, async (Limit, consistent, otherwise) => {
    const res = await strong({ ProjectionExpression: 'payload', Limit })
    expect(res.Items).toEqual(small.slice(0, Limit).map(({ payload }) => ({ payload })))
    expect(res.LastEvaluatedKey).toEqual(keysOf(small[Limit - 1]))
    expect(res.ConsumedCapacity).toEqual(consistent)

    expect((await eventual({ ProjectionExpression: 'payload', Limit }, Limit)).ConsumedCapacity).toEqual(otherwise)
  })

  it('Limit 3 with nothing to fetch costs one block of index, where the whole index costs four', async () => {
    const res = await strong({ Limit: 3 })
    expect(res.Count).toBe(3)
    expect(res.LastEvaluatedKey).toEqual(keysOf(small[2]))
    expect(res.ConsumedCapacity).toEqual(capacity('lsi-keys', 1, 0, 1))
  })

  it('a Limit past the last entry reads to the end and is charged as the whole Scan', async () => {
    const res = await strong({ ProjectionExpression: 'payload', Limit: 4 })
    expect(res.Count).toBe(3)
    expect(res.LastEvaluatedKey).toBeUndefined()
    expect(res.ConsumedCapacity).toEqual(capacity('lsi-keys', 13, 9, 4))
  })

  // ── FilterExpression ─────────────────────────────────────────────────

  // A Scan accepts a filter on an attribute the index does not project. The
  // filter sees what the Scan read: without a fetch the attribute is absent
  // from every entry, and with one it holds the fetched value.
  const G1 = { ExpressionAttributeValues: { ':g': { S: 'g1' } } }
  const SIZE = { ExpressionAttributeValues: { ':n': { N: '2000' } } }

  it.each([
    ['attribute_exists', { FilterExpression: 'attribute_exists(payload)' }, 0],
    ['attribute_not_exists', { FilterExpression: 'attribute_not_exists(payload)' }, 3],
    ['an equality', { FilterExpression: 'gpk = :g', ...G1 }, 0],
    ['a size comparison', { FilterExpression: 'size(payload) > :n', ...SIZE }, 0],
  ] as const)('with nothing fetched, %s on an unprojected attribute sees it as absent', async (_label, filter, count) => {
    const res = await strong(filter)
    expect(res.Count).toBe(count)
    expect(res.ScannedCount).toBe(3)
    expect(res.ConsumedCapacity).toEqual(capacity('lsi-keys', 4, 0, 4))
  })

  it.each([
    ['attribute_not_exists on the projected attribute', { ProjectionExpression: 'payload', FilterExpression: 'attribute_not_exists(payload)' }, 0],
    ['a size comparison on the projected attribute', { ProjectionExpression: 'payload', FilterExpression: 'size(payload) > :n', ...SIZE }, 2],
    ['an equality on an attribute the projection did not name', { ProjectionExpression: 'payload', FilterExpression: 'gpk = :g', ...G1 }, 3],
    ['a size comparison under Select ALL_ATTRIBUTES', { Select: 'ALL_ATTRIBUTES', FilterExpression: 'size(payload) > :n', ...SIZE }, 2],
  ] as const)('with a fetch, %s sees the fetched value', async (_label, request, count) => {
    const res = await strong(request)
    expect(res.Count).toBe(count)
    expect(res.ScannedCount).toBe(3)
    // Every item is fetched and billed, whatever the filter keeps.
    expect(res.ConsumedCapacity).toEqual(capacity('lsi-keys', 13, 9, 4))
  })

  // ── Where a page ends ────────────────────────────────────────────────

  // The 1 MB a page may hold is counted in what the Scan fetched, not in the
  // index entries it walked. The sixteen entries of `big-keys` are a few
  // hundred bytes of index; the items behind them are 1.2 MB.
  it('a Scan of a KEYS_ONLY LSI that fetches nothing returns sixteen large items on one page', async () => {
    const res = await scan('big-keys', { ConsistentRead: true })
    expect(res.Items).toEqual(big.map(({ pk, sk, bsk }) => ({ pk, sk, bsk })))
    expect(res.LastEvaluatedKey).toBeUndefined()
    expect(res.ConsumedCapacity?.Table).toEqual({ CapacityUnits: 0 })
  })

  it.each([
    ['ProjectionExpression', { ProjectionExpression: 'payload' }],
    ['Select ALL_ATTRIBUTES', { Select: 'ALL_ATTRIBUTES' }],
  ] as const)('the same Scan fetching through %s ends its page on the item that crosses 1 MB', { timeout: 60_000 }, async (_label, extra) => {
    const first = await scan('big-keys', { ConsistentRead: true, ...extra })
    expect(first.Count).toBe(14)
    expect(first.ScannedCount).toBe(14)
    expect(first.LastEvaluatedKey).toEqual({ pk: { S: 'big' }, sk: { S: 'k14' }, bsk: { S: 'k14' } })
    // Fourteen items of 19 blocks each, at the least.
    expect(first.ConsumedCapacity?.Table?.CapacityUnits).toBeGreaterThanOrEqual(266)

    const second = await scan('big-keys', { ConsistentRead: true, ...extra, ExclusiveStartKey: first.LastEvaluatedKey })
    expect(second.Count).toBe(2)
    expect(second.LastEvaluatedKey).toBeUndefined()
  })

  // The filter runs on the fetched items, so a filter that keeps nothing still
  // fills the page.
  it('a filter that keeps nothing does not move the end of a fetching page', { timeout: 60_000 }, async () => {
    const res = await scan('big-keys', {
      ConsistentRead: true,
      ProjectionExpression: 'payload',
      FilterExpression: 'attribute_not_exists(payload)',
    })
    expect(res.Count).toBe(0)
    expect(res.ScannedCount).toBe(14)
    expect(res.LastEvaluatedKey).toEqual({ pk: { S: 'big' }, sk: { S: 'k14' }, bsk: { S: 'k14' } })
  })
})
