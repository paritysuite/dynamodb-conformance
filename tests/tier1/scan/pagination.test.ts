import {
  DeleteItemCommand,
  PutItemCommand,
  ScanCommand,
  type AttributeValue,
  type ScanCommandInput,
  type ScanCommandOutput,
} from '@aws-sdk/client-dynamodb'
import { ddb } from '../../../src/client.js'
import {
  compositeTableDef,
  createTable,
  declareTables,
  deleteTable,
  expectDynamoError,
  hashTableDef,
  uniqueTableName,
} from '../../../src/helpers.js'
import type { TestTableDef } from '../../../src/types.js'

// The shared tables are only used for refused requests, which read nothing.
declareTables(hashTableDef, compositeTableDef)

type Key = Record<string, AttributeValue>

describe('Scan — pagination', { tags: ['scan', 'data-plane'] }, () => {
  // A table of its own. A Scan reads whatever the table holds, so exact counts
  // and exact pages are only assertable where nothing else writes.
  const tableDef: TestTableDef = {
    name: uniqueTableName('scan_page'),
    hashKey: { name: 'pk', type: 'S' },
    billingMode: 'PAY_PER_REQUEST',
  }
  const items = ['a', 'b', 'c', 'd', 'e', 'f'].map((letter, i) => ({
    pk: { S: `spage-${letter}` },
    keep: { S: i % 2 === 0 ? 'yes' : 'no' },
  }))
  const kept = new Set(items.filter((item) => item.keep.S === 'yes').map((item) => item.pk.S))

  beforeAll(async () => {
    await createTable(tableDef)
    await Promise.all(
      items.map((Item) => ddb.send(new PutItemCommand({ TableName: tableDef.name, Item }))),
    )
  })

  afterAll(async () => {
    await deleteTable(tableDef.name)
  })

  const scan = (extra: Partial<ScanCommandInput> = {}): Promise<ScanCommandOutput> =>
    ddb.send(new ScanCommand({ TableName: tableDef.name, ConsistentRead: true, ...extra }))

  /** Every page of a Scan, following LastEvaluatedKey until there is none. */
  async function pages(extra: Partial<ScanCommandInput>): Promise<ScanCommandOutput[]> {
    const out: ScanCommandOutput[] = []
    let startKey: Key | undefined
    do {
      const page = await scan({ ...extra, ExclusiveStartKey: startKey })
      out.push(page)
      startKey = page.LastEvaluatedKey
    } while (startKey && out.length < 20)
    return out
  }

  const partitionKeys = (page: ScanCommandOutput) => (page.Items ?? []).map((item) => item.pk.S!)
  const key = (pk: string): Key => ({ pk: { S: pk } })

  /** The order an unpaged Scan returns the six items in. */
  async function scanOrder(): Promise<string[]> {
    const page = await scan()
    expect([...partitionKeys(page)].sort()).toEqual(items.map((item) => item.pk.S))
    return partitionKeys(page)
  }

  // ported from aws-emulator-evaluation-suite: dynamodb/query-limit-at-partition-count-keeps-lastevaluatedkey-scan-limit-above-count-drops-it
  it('returns every item and no LastEvaluatedKey when Limit is above the number of items', async () => {
    const order = await scanOrder()

    for (const Limit of [7, 100]) {
      const page = await scan({ Limit })
      expect(partitionKeys(page)).toEqual(order)
      expect(page.Count).toBe(6)
      expect(page.ScannedCount).toBe(6)
      expect(page.LastEvaluatedKey).toBeUndefined()
    }
  })

  it('returns a LastEvaluatedKey naming the last item when Limit equals the number of items', async () => {
    const order = await scanOrder()

    // The Scan stops on reaching Limit, without looking for a seventh item.
    const page = await scan({ Limit: 6 })
    expect(partitionKeys(page)).toEqual(order)
    expect(page.LastEvaluatedKey).toEqual(key(order[5]))

    const after = await scan({ Limit: 6, ExclusiveStartKey: page.LastEvaluatedKey })
    expect(after.Items).toEqual([])
    expect(after.Count).toBe(0)
    expect(after.ScannedCount).toBe(0)
    expect(after.LastEvaluatedKey).toBeUndefined()
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/scan-pagination-exclusive-start-key
  it('visits each item once on a Limit 1 walk, in the order of an unpaged Scan', async () => {
    const order = await scanOrder()

    const walked = await pages({ Limit: 1 })

    // Six pages of one item, each naming its item as the LastEvaluatedKey, and
    // a seventh that is empty and ends the walk.
    expect(walked.map(partitionKeys)).toEqual([...order.map((pk) => [pk]), []])
    expect(walked.slice(0, 6).map((page) => page.LastEvaluatedKey)).toEqual(order.map(key))
    expect(walked[6].LastEvaluatedKey).toBeUndefined()
  })

  it('returns the key of the last item read as the LastEvaluatedKey when a filter matches nothing', async () => {
    const order = await scanOrder()

    const page = await scan({ Limit: 4, FilterExpression: 'attribute_exists(absent)' })

    expect(page.Items).toEqual([])
    expect(page.Count).toBe(0)
    expect(page.ScannedCount).toBe(4)
    // The fourth item read, although no item was returned.
    expect(page.LastEvaluatedKey).toEqual(key(order[3]))
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/scan-exclusive-start-key-naming-a-deleted-item-resumes-without-error
  it('resumes after an ExclusiveStartKey whose item has since been deleted', async () => {
    const order = await scanOrder()
    const first = await scan({ Limit: 2 })
    expect(first.LastEvaluatedKey).toEqual(key(order[1]))
    const deleted = items.find((item) => item.pk.S === order[1])!

    await ddb.send(new DeleteItemCommand({ TableName: tableDef.name, Key: key(order[1]) }))
    try {
      // The key marks a position in the table, not an item that must exist.
      const rest = await scan({ ExclusiveStartKey: first.LastEvaluatedKey })
      expect(partitionKeys(rest)).toEqual(order.slice(2))
      expect(rest.LastEvaluatedKey).toBeUndefined()

      // A filter applies to the items after that position, as on any page.
      const filtered = await scan({
        ExclusiveStartKey: first.LastEvaluatedKey,
        FilterExpression: 'keep = :yes',
        ExpressionAttributeValues: { ':yes': { S: 'yes' } },
      })
      expect(partitionKeys(filtered)).toEqual(order.slice(2).filter((pk) => kept.has(pk)))
      expect(filtered.ScannedCount).toBe(4)
    } finally {
      await ddb.send(new PutItemCommand({ TableName: tableDef.name, Item: deleted }))
    }
  })

  it('accepts an ExclusiveStartKey naming a partition key that was never written', async () => {
    const order = await scanOrder()

    // The key takes the place its hash gives it in the scan order, so what
    // comes back is the tail of that order from there, possibly nothing.
    for (const pk of ['spage-never-1', 'spage-never-2', 'spage-never-3', 'spage-never-4']) {
      const page = await scan({ ExclusiveStartKey: key(pk) })
      const returned = partitionKeys(page)
      expect(returned).toEqual(order.slice(order.length - returned.length))
      expect(page.LastEvaluatedKey).toBeUndefined()
    }
  })
})

describe('Scan — ExclusiveStartKey validation', { tags: ['scan', 'data-plane', 'negative-path'] }, () => {
  // The message is matched on the sentence every region gives. Some regions
  // append a second sentence about the key schema.
  const rejects = (tableName: string, startKey: Key) =>
    expectDynamoError(
      () => ddb.send(new ScanCommand({ TableName: tableName, ExclusiveStartKey: startKey })),
      'ValidationException',
      /The provided starting key is invalid/,
    )

  it('rejects a key attribute of the wrong type', async () => {
    await rejects(hashTableDef.name, { pk: { N: '1' } })
    await rejects(compositeTableDef.name, { pk: { S: 'spage-a' }, sk: { N: '1' } })
  })

  it('rejects a key carrying an attribute outside the key schema', async () => {
    await rejects(hashTableDef.name, { pk: { S: 'spage-a' }, extra: { S: 'x' } })
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/exclusive-start-key-outside-range-and-missing-attribute-rejected
  it('rejects a key missing the sort key on a table that has one', async () => {
    await rejects(compositeTableDef.name, { pk: { S: 'spage-a' } })
  })
})
