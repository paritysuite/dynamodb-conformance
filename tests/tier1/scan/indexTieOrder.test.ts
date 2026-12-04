import {
  CreateTableCommand,
  PutItemCommand,
  QueryCommand,
  ScanCommand,
  type AttributeValue,
  type ScanCommandInput,
} from '@aws-sdk/client-dynamodb'
import { ddb } from '../../../src/client.js'
import {
  uniqueTableName,
  waitUntilActive,
  deleteTable,
  waitForGsiConsistency,
  tieOrderTableInput,
  TIE_ORDER_ITEMS,
} from '../../../src/helpers.js'

// Captured in eu-west-2 and us-west-2, 2026-11-30, on two fresh tables in each
// region, for LSIs and for GSIs with and without a sort key.
//
// A Scan of an index returns each index partition whole, and inside a
// partition it returns the rows in the order an ascending Query of that
// partition does: by index sort key, and rows tied on the index key in the
// same fixed order the Query gives them. A paged Scan returns the unpaged
// order. tests/tier1/query/indexTieOrder.test.ts pins what that order is; the
// tests here pin that Scan agrees with it.
//
// A table of its own, created fresh, so the order is read from the key values
// and nothing else.

const tableName = uniqueTableName('tieOrderScan')

type Row = Record<string, AttributeValue>
type Index = 'l-all' | 'g-all'

// The attribute each index is partitioned on. Both hold partition `tie` (six
// rows on one index key) and partition `k` (four rows, two of them tied on the
// LSI and none on the GSI).
const HASH: Record<Index, 'pk' | 'g'> = { 'l-all': 'pk', 'g-all': 'g' }
const PARTITIONS = ['tie', 'k']
const LAST_KEY: Record<Index, string[]> = { 'l-all': ['l', 'pk', 'sk'], 'g-all': ['g', 'l', 'pk', 'sk'] }

const keys = (rows: Row[]) => rows.map((r) => `${r.pk?.S}|${r.sk?.S}`)

interface Walk {
  rows: Row[]
  pageSizes: number[]
  lastKeys: Row[]
}

async function scanWalk(IndexName: Index, extra: Partial<ScanCommandInput> = {}): Promise<Walk> {
  const walk: Walk = { rows: [], pageSizes: [], lastKeys: [] }
  let ExclusiveStartKey: Row | undefined
  do {
    const res = await ddb.send(
      new ScanCommand({
        TableName: tableName,
        IndexName,
        // A GSI refuses ConsistentRead, and the LSI's order is the same either way.
        ConsistentRead: IndexName === 'l-all' ? true : undefined,
        ExclusiveStartKey,
        ...extra,
      }),
    )
    walk.rows.push(...(res.Items ?? []))
    walk.pageSizes.push((res.Items ?? []).length)
    ExclusiveStartKey = res.LastEvaluatedKey
    if (ExclusiveStartKey) walk.lastKeys.push(ExclusiveStartKey)
    // A walk that never ends is a failure, not a hang.
    expect(walk.pageSizes.length).toBeLessThanOrEqual(40)
  } while (ExclusiveStartKey)
  return walk
}

async function queryPartition(IndexName: Index, partition: string): Promise<Row[]> {
  const res = await ddb.send(
    new QueryCommand({
      TableName: tableName,
      IndexName,
      KeyConditionExpression: '#h = :h',
      ExpressionAttributeNames: { '#h': HASH[IndexName] },
      ExpressionAttributeValues: { ':h': { S: partition } },
      ConsistentRead: IndexName === 'l-all' ? true : undefined,
    }),
  )
  return res.Items ?? []
}

let ready: Promise<void> = Promise.resolve()

// Started here and awaited before each case, so a table or index that never
// becomes ready fails every case as a failed observation instead of skipping
// them all.
beforeAll(() => {
  ready = (async () => {
    await ddb.send(new CreateTableCommand(tieOrderTableInput(tableName)))
    await waitUntilActive(tableName)
    for (const Item of TIE_ORDER_ITEMS) {
      await ddb.send(new PutItemCommand({ TableName: tableName, Item }))
    }
    // Every row, not the first: a GSI read part-way through filling returns a
    // subset in the right order and would read as a wrong order.
    for (const [value, expectedCount] of [['tie', 6], ['k', 4]] as const) {
      await waitForGsiConsistency({
        tableName,
        indexName: 'g-all',
        partitionKey: { name: 'g', value: { S: value } },
        expectedCount,
      })
    }
  })()
  ready.catch(() => {})
})

beforeEach(async () => {
  await ready
})

afterAll(async () => {
  await deleteTable(tableName)
})

describe('Scan - order of rows tied on an index key', { tags: ['scan', 'data-plane', 'gsi', 'lsi'] }, () => {
  const INDEXES: [string, Index][] = [
    ['an LSI', 'l-all'],
    ['a GSI with a sort key', 'g-all'],
  ]

  it.each(INDEXES)('returns each partition of %s in the order a Query of it does, ties included', async (_title, index) => {
    const scanned = (await scanWalk(index)).rows
    expect(scanned).toHaveLength(TIE_ORDER_ITEMS.length)

    // The partitions in the order the Scan reached them, each one whole.
    const reached = [...new Set(scanned.map((r) => r[HASH[index]]?.S))]
    expect([...reached].sort()).toEqual([...PARTITIONS].sort())
    const queried: string[] = []
    for (const partition of reached) queried.push(...keys(await queryPartition(index, partition!)))

    expect(keys(scanned)).toEqual(queried)
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/lsi-scan-pagination-over-tied-index-sort-key
  it('walks an LSI in the unpaged order at every page size', async () => {
    const unpaged = keys((await scanWalk('l-all')).rows)
    expect(keys((await scanWalk('l-all')).rows)).toEqual(unpaged)
    for (const Limit of [1, 2, 3, 5, 7, 10]) {
      const walk = await scanWalk('l-all', { Limit })
      expect(keys(walk.rows)).toEqual(unpaged)
      expect(Math.max(...walk.pageSizes)).toBeLessThanOrEqual(Limit)
      expect(walk.lastKeys.length).toBeGreaterThanOrEqual(1)
      for (const lastKey of walk.lastKeys) expect(Object.keys(lastKey).sort()).toEqual(LAST_KEY['l-all'])
    }
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/gsi-scan-pagination-over-tied-index-sort-key
  it('walks a GSI in the unpaged order at every page size', async () => {
    const unpaged = keys((await scanWalk('g-all')).rows)
    expect(keys((await scanWalk('g-all')).rows)).toEqual(unpaged)
    for (const Limit of [1, 2, 3, 5, 7, 10]) {
      const walk = await scanWalk('g-all', { Limit })
      expect(keys(walk.rows)).toEqual(unpaged)
      expect(Math.max(...walk.pageSizes)).toBeLessThanOrEqual(Limit)
      expect(walk.lastKeys.length).toBeGreaterThanOrEqual(1)
      for (const lastKey of walk.lastKeys) expect(Object.keys(lastKey).sort()).toEqual(LAST_KEY['g-all'])
    }
  })
})
