import {
  DeleteItemCommand,
  PutItemCommand,
  QueryCommand,
  type AttributeValue,
  type QueryCommandInput,
  type QueryCommandOutput,
} from '@aws-sdk/client-dynamodb'
import { ddb } from '../../../src/client.js'
import {
  cleanupItems,
  compositeNTableDef,
  compositeTableDef,
  declareTables,
  expectDynamoError,
} from '../../../src/helpers.js'

declareTables(compositeTableDef, compositeNTableDef)

type Key = Record<string, AttributeValue>

const query = (
  tableName: string,
  pk: string,
  extra: Partial<QueryCommandInput> = {},
): Promise<QueryCommandOutput> =>
  ddb.send(
    new QueryCommand({
      TableName: tableName,
      KeyConditionExpression: 'pk = :pk',
      ExpressionAttributeValues: { ':pk': { S: pk } },
      ConsistentRead: true,
      ...extra,
    }),
  )

/** Every page of a Query, following LastEvaluatedKey until there is none. */
async function pages(
  tableName: string,
  pk: string,
  extra: Partial<QueryCommandInput>,
  maxPages: number,
): Promise<QueryCommandOutput[]> {
  const out: QueryCommandOutput[] = []
  let startKey: Key | undefined
  do {
    const page = await query(tableName, pk, { ...extra, ExclusiveStartKey: startKey })
    out.push(page)
    startKey = page.LastEvaluatedKey
  } while (startKey && out.length < maxPages)
  return out
}

const sortKeys = (page: QueryCommandOutput) => (page.Items ?? []).map((item) => item.sk.S)

describe('Query — pagination', { tags: ['query', 'data-plane'] }, () => {
  const table = compositeTableDef.name
  const THREE = 'qpage-three'
  const TEN = 'qpage-ten'
  const FIVE = 'qpage-five'
  const threeKeys = ['001', '002', '003']
  const tenKeys = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j']
  const fiveKeys = ['a', 'b', 'c', 'd', 'e']
  const key = (pk: string, sk: string): Key => ({ pk: { S: pk }, sk: { S: sk } })
  const allKeys = [
    ...threeKeys.map((sk) => key(THREE, sk)),
    ...tenKeys.map((sk) => key(TEN, sk)),
    ...fiveKeys.map((sk) => key(FIVE, sk)),
  ]

  beforeAll(async () => {
    await Promise.all(allKeys.map((Item) => ddb.send(new PutItemCommand({ TableName: table, Item }))))
  })

  afterAll(async () => {
    await cleanupItems(table, allKeys)
  })

  it('returns every item when Limit equals the number of items in the partition', async () => {
    const page = await query(table, THREE, { Limit: 3 })

    expect(sortKeys(page)).toEqual(threeKeys)
    expect(page.Count).toBe(3)
    expect(page.ScannedCount).toBe(3)
    // Whether this page carries a LastEvaluatedKey is not fixed. With the same
    // three items under different partition keys of one table, DynamoDB returned
    // a key on every read of some partitions and on no read of others, and a
    // descending read changed which. A key that is returned names the last item.
    expect([undefined, key(THREE, '003')]).toContainEqual(page.LastEvaluatedKey)
  })

  it('returns an empty page with no LastEvaluatedKey when resumed from the last item', async () => {
    const forward = await query(table, THREE, { Limit: 3, ExclusiveStartKey: key(THREE, '003') })
    expect(forward.Items).toEqual([])
    expect(forward.Count).toBe(0)
    expect(forward.ScannedCount).toBe(0)
    expect(forward.LastEvaluatedKey).toBeUndefined()

    const backward = await query(table, THREE, {
      Limit: 3,
      ScanIndexForward: false,
      ExclusiveStartKey: key(THREE, '001'),
    })
    expect(backward.Items).toEqual([])
    expect(backward.Count).toBe(0)
    expect(backward.LastEvaluatedKey).toBeUndefined()
  })

  it('returns no LastEvaluatedKey when Limit is one above the number of items', async () => {
    const page = await query(table, THREE, { Limit: 4 })

    expect(sortKeys(page)).toEqual(threeKeys)
    expect(page.LastEvaluatedKey).toBeUndefined()
  })

  it('returns the key of the last item read as the LastEvaluatedKey', async () => {
    const forward = await query(table, THREE, { Limit: 2 })
    expect(sortKeys(forward)).toEqual(['001', '002'])
    // Exactly the table's key attributes, with the values of the last item.
    expect(forward.LastEvaluatedKey).toEqual(key(THREE, '002'))

    const backward = await query(table, THREE, { Limit: 2, ScanIndexForward: false })
    expect(sortKeys(backward)).toEqual(['003', '002'])
    expect(backward.LastEvaluatedKey).toEqual(key(THREE, '002'))
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/query-never-returns-an-empty-page-with-a-last-evaluated-key
  it('returns no LastEvaluatedKey for a partition with no items', async () => {
    for (const extra of [{}, { Limit: 1 }, { ScanIndexForward: false }]) {
      const page = await query(table, 'qpage-nobody', extra)
      expect(page.Items).toEqual([])
      expect(page.Count).toBe(0)
      expect(page.ScannedCount).toBe(0)
      expect(page.LastEvaluatedKey).toBeUndefined()
    }
  })

  it('visits each item once, in order, on a Limit 1 walk in either direction', async () => {
    for (const forward of [true, false]) {
      const walked = await pages(table, TEN, { Limit: 1, ScanIndexForward: forward }, 20)
      const expected = forward ? tenKeys : [...tenKeys].reverse()

      // One item a page, each page's LastEvaluatedKey naming the item it holds.
      expect(walked.slice(0, 10).map(sortKeys)).toEqual(expected.map((sk) => [sk]))
      expect(walked.slice(0, 9).map((page) => page.LastEvaluatedKey)).toEqual(
        expected.slice(0, 9).map((sk) => key(TEN, sk)),
      )
      // The tenth page may or may not carry a key. If it does, the page it
      // leads to is empty and ends the walk.
      expect(walked.length).toBeLessThanOrEqual(11)
      expect(walked.slice(10).flatMap(sortKeys)).toEqual([])
      expect(walked[walked.length - 1].LastEvaluatedKey).toBeUndefined()
    }
  })

  it('resumes after an ExclusiveStartKey whose item has since been deleted', async () => {
    const first = await query(table, FIVE, { Limit: 2 })
    expect(first.LastEvaluatedKey).toEqual(key(FIVE, 'b'))

    await ddb.send(new DeleteItemCommand({ TableName: table, Key: key(FIVE, 'b') }))
    try {
      // The key marks a position in the partition, not an item that must exist.
      const rest = await query(table, FIVE, { ExclusiveStartKey: first.LastEvaluatedKey })
      expect(sortKeys(rest)).toEqual(['c', 'd', 'e'])
      expect(rest.LastEvaluatedKey).toBeUndefined()

      const before = await query(table, FIVE, {
        ExclusiveStartKey: first.LastEvaluatedKey,
        ScanIndexForward: false,
      })
      expect(sortKeys(before)).toEqual(['a'])
    } finally {
      await ddb.send(new PutItemCommand({ TableName: table, Item: key(FIVE, 'b') }))
    }
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/query-exclusive-start-key-never-written-item-returns-empty-page-and-missing-sort-key-rejected
  it('accepts an ExclusiveStartKey naming a sort key that was never written', async () => {
    const between = await query(table, FIVE, { ExclusiveStartKey: key(FIVE, 'bb') })
    expect(sortKeys(between)).toEqual(['c', 'd', 'e'])

    const beforeTheFirst = await query(table, FIVE, { ExclusiveStartKey: key(FIVE, '0') })
    expect(sortKeys(beforeTheFirst)).toEqual(fiveKeys)

    const pastTheLast = await query(table, FIVE, { ExclusiveStartKey: key(FIVE, 'zz') })
    expect(pastTheLast.Items).toEqual([])
    expect(pastTheLast.Count).toBe(0)
    expect(pastTheLast.LastEvaluatedKey).toBeUndefined()
  })
})

describe('Query — pagination over a numeric sort key', { tags: ['query', 'data-plane'] }, () => {
  const table = compositeNTableDef.name
  const PK = 'qpage-numeric'
  // Thirty numbers whose numeric order differs from the order of their text.
  const numbers = [
    -100, -20, -3, -1.5, 0, 0.5, 1, 2, 3, 9, 10, 11, 19, 20, 21, 99, 100, 101, 199, 200, 999, 1000,
    1001, 1999, 2000, 9999, 10000, 100000, 1000000, 10000000000,
  ]
  const key = (n: number): Key => ({ pk: { S: PK }, sk: { N: String(n) } })
  const numericKeys = (page: QueryCommandOutput) => (page.Items ?? []).map((item) => Number(item.sk.N))

  beforeAll(async () => {
    await Promise.all(
      numbers.map((n) => ddb.send(new PutItemCommand({ TableName: table, Item: key(n) }))),
    )
  })

  afterAll(async () => {
    await cleanupItems(table, numbers.map(key))
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/query-pagination-covers-every-item-exactly-once-in-key-order
  it('covers every item once in numeric order across Limit 7 pages, ascending and descending', async () => {
    for (const forward of [true, false]) {
      const expected = forward ? numbers : [...numbers].reverse()
      const walked = await pages(table, PK, { Limit: 7, ScanIndexForward: forward }, 10)

      // Four full pages and a last page of two, which ends the walk.
      expect(walked.map(numericKeys)).toEqual([
        expected.slice(0, 7),
        expected.slice(7, 14),
        expected.slice(14, 21),
        expected.slice(21, 28),
        expected.slice(28),
      ])
      expect(walked.slice(0, 4).map((page) => Number(page.LastEvaluatedKey!.sk.N))).toEqual([
        expected[6],
        expected[13],
        expected[20],
        expected[27],
      ])
      expect(walked[4].LastEvaluatedKey).toBeUndefined()
    }
  })
})

describe('Query — ExclusiveStartKey validation', { tags: ['query', 'data-plane', 'negative-path'] }, () => {
  const table = compositeTableDef.name
  const PK = 'qpage-esk'
  const rejects = (startKey: Key, message: string, extra: Partial<QueryCommandInput> = {}) =>
    expectDynamoError(
      () => query(table, PK, { ExclusiveStartKey: startKey, ...extra }),
      'ValidationException',
      message,
    )

  // ported from aws-emulator-evaluation-suite: dynamodb/query-base-table-exclusive-start-key-partition-key-type-mismatch-rejected
  it('rejects a key attribute of the wrong type', async () => {
    await rejects({ pk: { N: '1' }, sk: { S: 'a' } }, 'The provided starting key is invalid')
    await rejects({ pk: { S: PK }, sk: { N: '1' } }, 'The provided starting key is invalid')
    await rejects({ pk: { S: PK }, sk: { B: new Uint8Array([97]) } }, 'The provided starting key is invalid')
  })

  it('rejects a key carrying an attribute outside the key schema', async () => {
    await rejects(
      { pk: { S: PK }, sk: { S: 'a' }, extra: { S: 'x' } },
      'The provided starting key is invalid',
    )
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/query-exclusive-start-key-never-written-item-returns-empty-page-and-missing-sort-key-rejected
  it('rejects a key missing the sort key', async () => {
    await rejects({ pk: { S: PK } }, 'The provided starting key is invalid')
  })

  it('rejects a key from another partition', async () => {
    // Well formed, so it passes the schema check and fails on the key condition.
    await rejects(
      { pk: { S: 'qpage-elsewhere' }, sk: { S: 'a' } },
      'The provided starting key is outside query boundaries based on provided conditions',
    )
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/exclusive-start-key-outside-range-and-missing-attribute-rejected
  it('rejects a sort key outside the range the key condition selects, in either direction', async () => {
    await rejects({ pk: { S: PK }, sk: { S: 'a' } }, 'The provided starting key does not match the range key predicate', {
      KeyConditionExpression: 'pk = :pk AND sk > :sk',
      ExpressionAttributeValues: { ':pk': { S: PK }, ':sk': { S: 'c' } },
    })
    await rejects({ pk: { S: PK }, sk: { S: 'e' } }, 'The provided starting key does not match the range key predicate', {
      KeyConditionExpression: 'pk = :pk AND sk < :sk',
      ExpressionAttributeValues: { ':pk': { S: PK }, ':sk': { S: 'c' } },
      ScanIndexForward: false,
    })
  })
})
