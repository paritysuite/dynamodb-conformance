import {
  PutItemCommand,
  QueryCommand,
  ScanCommand,
  type AttributeValue,
  type QueryCommandInput,
  type QueryCommandOutput,
  type ScanCommandInput,
  type ScanCommandOutput,
} from '@aws-sdk/client-dynamodb'
import { ddb } from '../../../src/client.js'
import { region } from '../../../src/aws-config.js'
import { createTable, deleteTable, uniqueTableName } from '../../../src/helpers.js'
import { IndeterminateError } from '../../../src/indeterminate.js'
import { asciiOfBytes, itemBytes, itemOfBytes } from '../../../src/item-size.js'
import { ceilingsFor } from '../../../src/regions.js'
import type { TestTableDef } from '../../../src/types.js'

// Where a Query or Scan page ends when nothing but the 1 MB limit stops it.
//
// DynamoDB reads items until the data read passes 1 MB and ends the page on the
// item that took it past. That item is returned rather than held back for the
// next page, and the LastEvaluatedKey is its key. The limit is applied to what
// is read, before a FilterExpression, a ProjectionExpression or Select=COUNT
// shapes the response, so none of them moves the cut.
//
// The cut is not at a fixed byte. Measured in the documented item size
// (attribute names plus values), real DynamoDB ended a page anywhere between
// 1,048,576 bytes and about 10 KB short of it: the same items under two
// partition keys of one table were cut 7 KB apart, and eventually consistent
// reads of one partition moved between the two answers. So every fixture here
// keeps clear of the limit. The items before a page's last one total at most
// 1,024,000 bytes, and the page with its last item totals at least 1,073,152,
// which is 24,576 bytes of room either side.
//
// Each Query page asserted here also leaves an item unread behind it. Whether
// a Query returns a LastEvaluatedKey when the item that crosses 1 MB is the
// last one in the partition varies from one partition to the next, so no Query
// case depends on it. A Scan in that position always returns one, and the Scan
// cases below include it.

const ONE_MB = 1_048_576
// Ten of these are 1,000,000 bytes and the eleventh takes a page to 1,100,000.
const ITEM_BYTES = 100_000
const ITEM_COUNT = 14
const PAGE_ITEMS = 11

type Item = Record<string, AttributeValue>

const numbered = (prefix: string, n: number) => `${prefix}${String(n).padStart(2, '0')}`
const range = (from: number, to: number) =>
  Array.from({ length: Math.abs(to - from) + 1 }, (_, i) => (from <= to ? from + i : from - i))
const sk = (n: number) => numbered('k', n)
const sks = (from: number, to: number) => range(from, to).map(sk)
const sortKeys = (items: Item[] | undefined) => (items ?? []).map((item) => item.sk.S)

/**
 * `base` padded to `target` bytes with two attributes whose names carry the
 * padding and whose values are one byte each, so almost none of the item's size
 * is in a value.
 */
function itemOfNameBytes(target: number, base: Item): Item {
  const names = target - itemBytes(base) - 2
  const first = Math.floor(names / 2)
  const item = {
    ...base,
    [`a${asciiOfBytes(first - 1)}`]: { S: 'v' },
    [`b${asciiOfBytes(names - first - 1)}`]: { S: 'v' },
  }
  if (itemBytes(item) !== target) {
    throw new Error(`built an item of ${itemBytes(item)} bytes, asked for ${target}`)
  }
  return item
}

async function putAll(tableName: string, items: Item[]): Promise<void> {
  await Promise.all(items.map((Item) => ddb.send(new PutItemCommand({ TableName: tableName, Item }))))
}

const pageBytes = (items: Item[]) => items.reduce((total, item) => total + itemBytes(item), 0)

/** The page is the shortest run of items that passes 1 MB: over it with its last item, not without. */
function expectShortestRunPastOneMb(items: Item[]): void {
  expect(pageBytes(items)).toBeGreaterThan(ONE_MB)
  expect(pageBytes(items.slice(0, -1))).toBeLessThanOrEqual(ONE_MB)
}

describe('Page size limit (1MB) — Query', { tags: ['query', 'data-plane'] }, () => {
  const tableDef: TestTableDef = {
    name: uniqueTableName('lim_page_q'),
    hashKey: { name: 'pk', type: 'S' },
    rangeKey: { name: 'sk', type: 'S' },
    billingMode: 'PAY_PER_REQUEST',
  }

  // Fourteen 100,000-byte items, nearly all of it one string value.
  const EVEN = 'even'
  // The same sizes with the bytes in attribute names instead.
  const NAMES = 'names'
  // Uneven sizes. The first three total 1,024,000 bytes and the fourth, the
  // smallest but one, takes the page to 1,073,152.
  const UNEVEN = 'uneven'
  const UNEVEN_BYTES = [400_000, 400_000, 224_000, 49_152, 300_000, 1_000]

  const key = (pk: string, n: number) => ({ pk: { S: pk }, sk: { S: sk(n) } })

  beforeAll(async () => {
    await createTable(tableDef)
    await putAll(
      tableDef.name,
      range(1, ITEM_COUNT).map((n) => itemOfBytes(ITEM_BYTES, key(EVEN, n))),
    )
    await putAll(
      tableDef.name,
      range(1, ITEM_COUNT).map((n) => itemOfNameBytes(ITEM_BYTES, key(NAMES, n))),
    )
    await putAll(
      tableDef.name,
      UNEVEN_BYTES.map((bytes, i) => itemOfBytes(bytes, key(UNEVEN, i + 1))),
    )
  })

  afterAll(async () => {
    await deleteTable(tableDef.name)
  })

  const query = (pk: string, extra: Partial<QueryCommandInput> = {}): Promise<QueryCommandOutput> =>
    ddb.send(
      new QueryCommand({
        TableName: tableDef.name,
        KeyConditionExpression: 'pk = :pk',
        ExpressionAttributeValues: { ':pk': { S: pk } },
        ConsistentRead: true,
        ...extra,
      }),
    )

  /** Every page of a Query, following LastEvaluatedKey until there is none. */
  async function pages(pk: string, extra: Partial<QueryCommandInput> = {}): Promise<QueryCommandOutput[]> {
    const out: QueryCommandOutput[] = []
    let startKey: Item | undefined
    do {
      const page = await query(pk, { ...extra, ExclusiveStartKey: startKey })
      out.push(page)
      startKey = page.LastEvaluatedKey
    } while (startKey && out.length < ITEM_COUNT)
    return out
  }

  /**
   * Wait until eventually consistent reads see the whole partition, three walks
   * running. Called from the test rather than a beforeAll, so a replica that
   * never catches up is recorded as a failed observation, not as skipped tests.
   */
  async function eventualReadsSettled(pk: string, expected: number): Promise<void> {
    const start = Date.now()
    let streak = 0
    let seen = 0
    while (streak < 3) {
      const walked = await pages(pk, { ConsistentRead: false, Select: 'COUNT' })
      seen = walked.reduce((total, page) => total + (page.Count ?? 0), 0)
      // More rows than were written is an answer, not a lagging replica.
      if (seen > expected) return
      streak = seen === expected ? streak + 1 : 0
      if (streak < 3 && Date.now() - start > 15_000) {
        throw new IndeterminateError(
          'read-settle-timeout',
          `Timeout waiting for an eventually consistent read to see ${expected} rows in partition ${pk}; the last read saw ${seen}`,
        )
      }
    }
  }

  // ported from aws-emulator-evaluation-suite: dynamodb/query-natural-1mb-page-truncation
  it('ends the page on the item that takes it past 1 MB and returns the rest on the next', async () => {
    const walked = await pages(EVEN)
    const [first, second] = walked

    expect(walked).toHaveLength(2)
    expect(sortKeys(first.Items)).toEqual(sks(1, PAGE_ITEMS))
    expectShortestRunPastOneMb(first.Items!)
    // No filter, so everything read is returned.
    expect(first.Count).toBe(PAGE_ITEMS)
    expect(first.ScannedCount).toBe(PAGE_ITEMS)
    // The key of the last item returned, and nothing else.
    expect(first.LastEvaluatedKey).toEqual(key(EVEN, PAGE_ITEMS))

    expect(sortKeys(second.Items)).toEqual(sks(PAGE_ITEMS + 1, ITEM_COUNT))
    expect(second.Count).toBe(ITEM_COUNT - PAGE_ITEMS)
    expect(second.LastEvaluatedKey).toBeUndefined()
  })

  it('cuts by size rather than by item count when the items are uneven', async () => {
    const walked = await pages(UNEVEN)

    // Three items are 24,576 bytes short of 1 MB, so the page runs on to the
    // 49,152-byte fourth and stops there, with a 300,000-byte item still unread.
    expect(walked.map((page) => sortKeys(page.Items))).toEqual([sks(1, 4), sks(5, 6)])
    expectShortestRunPastOneMb(walked[0].Items!)
    expect(walked[0].LastEvaluatedKey).toEqual(key(UNEVEN, 4))
    expect(walked[1].LastEvaluatedKey).toBeUndefined()
  })

  it('counts attribute-name bytes towards the 1 MB', async () => {
    // Each item's values come to a few bytes. Were only values counted, all
    // fourteen items would fit in one page.
    const page = await query(NAMES)

    expect(sortKeys(page.Items)).toEqual(sks(1, PAGE_ITEMS))
    expectShortestRunPastOneMb(page.Items!)
    expect(page.LastEvaluatedKey).toEqual(key(NAMES, PAGE_ITEMS))
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/query-pages-at-1mb-before-a-never-matching-filter
  it('pages at the same item when a FilterExpression matches nothing', async () => {
    const walked = await pages(EVEN, { FilterExpression: 'attribute_exists(absent)' })

    // The limit applies to the items read, and the filter runs afterwards: each
    // page is empty but stops where the unfiltered page does.
    expect(walked).toHaveLength(2)
    expect(walked[0].Items).toEqual([])
    expect(walked[0].Count).toBe(0)
    expect(walked[0].ScannedCount).toBe(PAGE_ITEMS)
    expect(walked[0].LastEvaluatedKey).toEqual(key(EVEN, PAGE_ITEMS))
    expect(walked[1].Items).toEqual([])
    expect(walked[1].Count).toBe(0)
    expect(walked[1].ScannedCount).toBe(ITEM_COUNT - PAGE_ITEMS)
    expect(walked[1].LastEvaluatedKey).toBeUndefined()
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/query-select-count-capacity-matches-full-read-across-multipage-1mb-boundaries-with-mixed-item-sizes
  it('pages at the same item under Select COUNT', async () => {
    const walked = await pages(EVEN, { Select: 'COUNT' })

    // No item is returned, but the items counted are still read, 1 MB at a time.
    expect(walked.map((page) => page.Count)).toEqual([PAGE_ITEMS, ITEM_COUNT - PAGE_ITEMS])
    expect(walked.map((page) => page.ScannedCount)).toEqual([PAGE_ITEMS, ITEM_COUNT - PAGE_ITEMS])
    expect(walked[0].Items).toBeUndefined()
    expect(walked[0].LastEvaluatedKey).toEqual(key(EVEN, PAGE_ITEMS))
    expect(walked[1].LastEvaluatedKey).toBeUndefined()
  })

  it('pages at the same item under a ProjectionExpression', async () => {
    // The page returned is a few hundred bytes, but the limit is on the stored
    // items it was read from.
    const page = await query(EVEN, { ProjectionExpression: 'sk' })

    expect(page.Items).toEqual(sks(1, PAGE_ITEMS).map((s) => ({ sk: { S: s } })))
    expect(page.ScannedCount).toBe(PAGE_ITEMS)
    expect(page.LastEvaluatedKey).toEqual(key(EVEN, PAGE_ITEMS))
  })

  it('pages at the same item on an eventually consistent read', async () => {
    await eventualReadsSettled(EVEN, ITEM_COUNT)

    const page = await query(EVEN, { ConsistentRead: false })

    expect(sortKeys(page.Items)).toEqual(sks(1, PAGE_ITEMS))
    expect(page.LastEvaluatedKey).toEqual(key(EVEN, PAGE_ITEMS))
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/query-reverse-pages-at-1mb-in-descending-key-order
  it('pages a descending read from the other end of the partition', async () => {
    const walked = await pages(EVEN, { ScanIndexForward: false })

    expect(walked.map((page) => sortKeys(page.Items))).toEqual([sks(14, 4), sks(3, 1)])
    expectShortestRunPastOneMb(walked[0].Items!)
    expect(walked[0].LastEvaluatedKey).toEqual(key(EVEN, 4))
    expect(walked[1].LastEvaluatedKey).toBeUndefined()
  })

  it('measures the 1 MB from the ExclusiveStartKey, not from the start of the partition', async () => {
    const page = await query(EVEN, { ExclusiveStartKey: key(EVEN, 2) })

    expect(sortKeys(page.Items)).toEqual(sks(3, 13))
    expectShortestRunPastOneMb(page.Items!)
    expect(page.LastEvaluatedKey).toEqual(key(EVEN, 13))
  })

  it('returns ten items that total just under 1 MB in one page', async () => {
    // 1,000,000 bytes, 48,576 short of the limit, and the key condition ends
    // the read there.
    const page = await query(EVEN, {
      KeyConditionExpression: 'pk = :pk AND sk <= :last',
      ExpressionAttributeValues: { ':pk': { S: EVEN }, ':last': { S: sk(10) } },
    })

    expect(sortKeys(page.Items)).toEqual(sks(1, 10))
    expect(pageBytes(page.Items!)).toBe(10 * ITEM_BYTES)
    expect(page.LastEvaluatedKey).toBeUndefined()
  })
})

describe('Page size limit (1MB) — Scan', { tags: ['scan', 'data-plane'] }, () => {
  // Hash-only tables that hold nothing else, so a Scan reads exactly these
  // fourteen items. Every item is the same size, which makes the eleventh item
  // read the one that crosses 1 MB whatever order the table scans in.
  const tableDef: TestTableDef = {
    name: uniqueTableName('lim_page_s'),
    hashKey: { name: 'pk', type: 'S' },
    billingMode: 'PAY_PER_REQUEST',
  }
  const namesTableDef: TestTableDef = {
    name: uniqueTableName('lim_page_sn'),
    hashKey: { name: 'pk', type: 'S' },
    billingMode: 'PAY_PER_REQUEST',
  }
  const pks = range(1, ITEM_COUNT).map((n) => numbered('scan-', n))
  const partitionKeys = (items: Item[] | undefined) => (items ?? []).map((item) => item.pk.S)

  beforeAll(async () => {
    await Promise.all([createTable(tableDef), createTable(namesTableDef)])
    await putAll(
      tableDef.name,
      pks.map((pk) => itemOfBytes(ITEM_BYTES, { pk: { S: pk } })),
    )
    await putAll(
      namesTableDef.name,
      pks.map((pk) => itemOfNameBytes(ITEM_BYTES, { pk: { S: pk } })),
    )
  })

  afterAll(async () => {
    await Promise.all([deleteTable(tableDef.name), deleteTable(namesTableDef.name)])
  })

  const scan = (extra: Partial<ScanCommandInput> = {}): Promise<ScanCommandOutput> =>
    ddb.send(new ScanCommand({ TableName: tableDef.name, ConsistentRead: true, ...extra }))

  /** Every page of a Scan, following LastEvaluatedKey until there is none. */
  async function pages(extra: Partial<ScanCommandInput> = {}): Promise<ScanCommandOutput[]> {
    const out: ScanCommandOutput[] = []
    let startKey: Item | undefined
    do {
      const page = await scan({ ...extra, ExclusiveStartKey: startKey })
      out.push(page)
      startKey = page.LastEvaluatedKey
    } while (startKey && out.length < ITEM_COUNT)
    return out
  }

  /** The partition keys in the order this table scans them. */
  async function scanOrder(): Promise<string[]> {
    const walked = await pages({ ProjectionExpression: 'pk' })
    return walked.flatMap((page) => partitionKeys(page.Items)) as string[]
  }

  // ported from aws-emulator-evaluation-suite: dynamodb/scan-1mb-page-is-the-minimal-byte-prefix-crossing-the-limit
  it('ends the page on the item that takes it past 1 MB', async () => {
    const page = await scan()

    expect(page.Items).toHaveLength(PAGE_ITEMS)
    expectShortestRunPastOneMb(page.Items!)
    expect(page.Count).toBe(PAGE_ITEMS)
    expect(page.ScannedCount).toBe(PAGE_ITEMS)
    expect(page.LastEvaluatedKey).toEqual({ pk: page.Items![PAGE_ITEMS - 1].pk })
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/scan-1mb-page-boundary-on-a-hash-only-table-with-small-attributes
  it('returns every item once across the pages', async () => {
    const walked = await pages()

    expect(walked.map((page) => page.Count)).toEqual([PAGE_ITEMS, ITEM_COUNT - PAGE_ITEMS])
    expect(walked[1].LastEvaluatedKey).toBeUndefined()
    const seen = walked.flatMap((page) => partitionKeys(page.Items))
    // The length check is what catches an item returned on both pages.
    expect(seen).toHaveLength(ITEM_COUNT)
    expect([...seen].sort()).toEqual(pks)
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/scan-1mb-page-boundary-counts-attribute-name-bytes-not-only-values
  it('counts attribute-name bytes towards the 1 MB', async () => {
    // Each item's values come to a few bytes. Were only values counted, the
    // whole table would fit in one page.
    const page = await ddb.send(new ScanCommand({ TableName: namesTableDef.name, ConsistentRead: true }))

    expect(page.Items).toHaveLength(PAGE_ITEMS)
    expectShortestRunPastOneMb(page.Items!)
    expect(page.LastEvaluatedKey).toEqual({ pk: page.Items![PAGE_ITEMS - 1].pk })
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/scan-pages-at-1mb-with-and-without-never-matching-filter
  it('pages at the same item when a FilterExpression matches nothing', async () => {
    const unfiltered = await scan()
    const walked = await pages({ FilterExpression: 'attribute_exists(absent)' })

    expect(walked).toHaveLength(2)
    expect(walked[0].Items).toEqual([])
    expect(walked[0].Count).toBe(0)
    expect(walked[0].ScannedCount).toBe(PAGE_ITEMS)
    expect(walked[0].LastEvaluatedKey).toEqual(unfiltered.LastEvaluatedKey)
    expect(walked[1].Items).toEqual([])
    expect(walked[1].ScannedCount).toBe(ITEM_COUNT - PAGE_ITEMS)
    expect(walked[1].LastEvaluatedKey).toBeUndefined()
  })

  it('pages at the same item under Select COUNT and under a ProjectionExpression', async () => {
    const unfiltered = await scan()

    const counted = await pages({ Select: 'COUNT' })
    expect(counted.map((page) => page.Count)).toEqual([PAGE_ITEMS, ITEM_COUNT - PAGE_ITEMS])
    expect(counted[0].Items).toBeUndefined()
    expect(counted[0].LastEvaluatedKey).toEqual(unfiltered.LastEvaluatedKey)
    expect(counted[1].LastEvaluatedKey).toBeUndefined()

    // The projected page is a few hundred bytes, but the limit is on the
    // stored items it was read from.
    const projected = await scan({ ProjectionExpression: 'pk' })
    expect(projected.Items).toEqual(unfiltered.Items!.map((item) => ({ pk: item.pk })))
    expect(projected.ScannedCount).toBe(PAGE_ITEMS)
    expect(projected.LastEvaluatedKey).toEqual(unfiltered.LastEvaluatedKey)
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/scan-1mb-page-is-the-minimal-byte-prefix-crossing-the-limit
  it('returns a LastEvaluatedKey when the item that crosses 1 MB is the last in the table', async () => {
    const order = await scanOrder()
    expect(order).toHaveLength(ITEM_COUNT)

    // Eleven items remain after the third. The eleventh crosses 1 MB, so the
    // page ends on a LastEvaluatedKey although nothing is left to read.
    const page = await scan({ ExclusiveStartKey: { pk: { S: order[2] } } })
    expect(partitionKeys(page.Items)).toEqual(order.slice(3))
    expect(page.LastEvaluatedKey).toEqual({ pk: { S: order[ITEM_COUNT - 1] } })

    const after = await scan({ ExclusiveStartKey: page.LastEvaluatedKey })
    expect(after.Items).toEqual([])
    expect(after.Count).toBe(0)
    expect(after.ScannedCount).toBe(0)
    expect(after.LastEvaluatedKey).toBeUndefined()
  })

  it('returns ten items that total just under 1 MB in one page', async () => {
    const order = await scanOrder()
    expect(order).toHaveLength(ITEM_COUNT)

    // 1,000,000 bytes, 48,576 short of the limit: the Scan runs off the end of
    // the table first.
    const page = await scan({ ExclusiveStartKey: { pk: { S: order[3] } } })
    expect(partitionKeys(page.Items)).toEqual(order.slice(4))
    expect(pageBytes(page.Items!)).toBe(10 * ITEM_BYTES)
    expect(page.LastEvaluatedKey).toBeUndefined()
  })
})

describe('Page size limit (1MB) — index reads', { tags: ['query', 'scan', 'data-plane', 'gsi'] }, () => {
  // Two indexes on the same key: one projects every attribute, the other only
  // the keys. Fourteen 100,000-byte items share one index partition.
  const tableDef: TestTableDef = {
    name: uniqueTableName('lim_page_i'),
    hashKey: { name: 'pk', type: 'S' },
    rangeKey: { name: 'sk', type: 'S' },
    gsis: [
      {
        indexName: 'all',
        hashKey: { name: 'g', type: 'S' },
        rangeKey: { name: 'sk', type: 'S' },
        projectionType: 'ALL',
      },
      {
        indexName: 'keys',
        hashKey: { name: 'g', type: 'S' },
        rangeKey: { name: 'sk', type: 'S' },
        projectionType: 'KEYS_ONLY',
      },
    ],
    billingMode: 'PAY_PER_REQUEST',
  }
  const PK = 'base'
  const G = 'shared'
  const key = (n: number) => ({ pk: { S: PK }, sk: { S: sk(n) } })
  const indexKey = (n: number) => ({ ...key(n), g: { S: G } })

  beforeAll(async () => {
    await createTable(tableDef)
    await putAll(
      tableDef.name,
      range(1, ITEM_COUNT).map((n) => itemOfBytes(ITEM_BYTES, indexKey(n))),
    )
  })

  afterAll(async () => {
    await deleteTable(tableDef.name)
  })

  const queryIndex = (indexName: string, extra: Partial<QueryCommandInput> = {}): Promise<QueryCommandOutput> =>
    ddb.send(
      new QueryCommand({
        TableName: tableDef.name,
        IndexName: indexName,
        KeyConditionExpression: 'g = :g',
        ExpressionAttributeValues: { ':g': { S: G } },
        ...extra,
      }),
    )

  /** How many entries an index holds under the shared key, across however many pages. */
  async function indexCount(indexName: string): Promise<number> {
    let total = 0
    let requests = 0
    let startKey: Item | undefined
    do {
      const page = await queryIndex(indexName, { Select: 'COUNT', ExclusiveStartKey: startKey })
      total += page.Count ?? 0
      startKey = page.LastEvaluatedKey
      requests++
    } while (startKey && requests < ITEM_COUNT)
    return total
  }

  /**
   * Wait for both indexes to hold all fourteen entries. Index reads are
   * eventually consistent, and waitForGsiConsistency counts one page, which a
   * partition over 1 MB never fits in. Called from each test rather than a
   * beforeAll, so an index that never settles is a failed observation.
   */
  async function indexesSettled(): Promise<void> {
    const start = Date.now()
    const timeoutMs = ceilingsFor(region).gsiConsistencyMs
    for (;;) {
      const [all, keys] = [await indexCount('all'), await indexCount('keys')]
      if (all >= ITEM_COUNT && keys >= ITEM_COUNT) return
      if (Date.now() - start > timeoutMs) {
        throw new IndeterminateError(
          'gsi-consistency-timeout',
          `Timeout waiting for the indexes to hold ${ITEM_COUNT} entries; the last read saw ${all} and ${keys}`,
        )
      }
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
  }

  it('a Query on an index projecting every attribute pages at the same item as the table', async () => {
    await indexesSettled()

    const base = await ddb.send(
      new QueryCommand({
        TableName: tableDef.name,
        KeyConditionExpression: 'pk = :pk',
        ExpressionAttributeValues: { ':pk': { S: PK } },
        ConsistentRead: true,
      }),
    )
    const page = await queryIndex('all')

    expect(sortKeys(base.Items)).toEqual(sks(1, PAGE_ITEMS))
    expect(sortKeys(page.Items)).toEqual(sks(1, PAGE_ITEMS))
    expectShortestRunPastOneMb(page.Items!)
    // An index LastEvaluatedKey carries the index key and the table key.
    expect(page.LastEvaluatedKey).toEqual(indexKey(PAGE_ITEMS))
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/keys-only-gsi-query-and-scan-page-by-projected-entry-size-not-base-item-size
  it('a Query on a KEYS_ONLY index returns every entry in one page', async () => {
    await indexesSettled()

    // The limit is on what the index stores. Its entries are the three key
    // attributes, a few dozen bytes each, however large the items they point to.
    const page = await queryIndex('keys')

    expect(page.Items).toEqual(range(1, ITEM_COUNT).map(indexKey))
    expect(page.Count).toBe(ITEM_COUNT)
    expect(page.LastEvaluatedKey).toBeUndefined()
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/keys-only-gsi-query-and-scan-page-by-projected-entry-size-not-base-item-size
  it('a Scan of a KEYS_ONLY index returns every entry in one page', async () => {
    await indexesSettled()

    const page = await ddb.send(new ScanCommand({ TableName: tableDef.name, IndexName: 'keys' }))

    expect(page.Items).toEqual(range(1, ITEM_COUNT).map(indexKey))
    expect(page.Count).toBe(ITEM_COUNT)
    expect(page.LastEvaluatedKey).toBeUndefined()
  })
})
