import {
  CreateTableCommand,
  PutItemCommand,
  QueryCommand,
  ScanCommand,
  type AttributeValue,
  type CreateTableCommandInput,
  type QueryCommandInput,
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

// Captured in eu-west-2 and us-east-1, 2026-11-05, and again in eu-west-2 and
// us-west-2, 2026-11-30.
//
// Rows that share an index key come back in a fixed order. It is not the table
// sort key in either direction and not write order, but it reproduces across
// fresh tables, write orders, regions and accounts. Descending is always the
// exact reverse of ascending.
//
// What decides the order is which table key attributes the index key leaves
// out. The LSI's key holds the table partition key, so its ties are broken by
// the table sort key alone; the GSI's key holds neither table key attribute,
// so its ties are broken by both. That is why the two lists below differ, and
// the describes further down pin each case by rule on larger fixtures.
//
// A table of its own, created fresh, so the order is read from the key values
// and nothing else.

const tableName = uniqueTableName('tieOrderQuery')

const LSI_ASC = ['row-b', 'row-a', 'row-c', 'row-f', 'row-d', 'row-e']
const GSI_ASC = ['row-a', 'row-f', 'row-b', 'row-e', 'row-d', 'row-c']

async function readTie(
  IndexName: 'l-all' | 'g-all',
  ScanIndexForward: boolean,
): Promise<(string | undefined)[]> {
  const lsi = IndexName === 'l-all'
  const res = await ddb.send(
    new QueryCommand({
      TableName: tableName,
      IndexName,
      KeyConditionExpression: lsi ? 'pk = :p AND l = :l' : 'g = :p AND l = :l',
      ExpressionAttributeValues: { ':p': { S: 'tie' }, ':l': { S: 't' } },
      ScanIndexForward,
      // A GSI refuses ConsistentRead, and the LSI's order is the same either way.
      ConsistentRead: lsi ? true : undefined,
    }),
  )
  return (res.Items ?? []).map((i) => i.sk?.S)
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
    // All six, not the first: a GSI read part-way through filling returns a
    // subset in the right order and would read as a wrong order.
    await waitForGsiConsistency({
      tableName,
      indexName: 'g-all',
      partitionKey: { name: 'g', value: { S: 'tie' } },
      expectedCount: 6,
    })
  })()
  ready.catch(() => {})
})

beforeEach(async () => {
  await ready
})

afterAll(async () => {
  await deleteTable(tableName)
})

describe('Query - order of rows tied on an index key', { tags: ['query', 'data-plane', 'gsi', 'lsi'] }, () => {
  it('returns LSI ties in a fixed order ascending', async () => {
    expect(await readTie('l-all', true)).toEqual(LSI_ASC)
  })

  it('returns LSI ties in the exact reverse descending', async () => {
    expect(await readTie('l-all', false)).toEqual([...LSI_ASC].reverse())
  })

  it('returns GSI ties in a fixed order ascending, different from the LSI', async () => {
    expect(await readTie('g-all', true)).toEqual(GSI_ASC)
  })

  it('returns GSI ties in the exact reverse descending', async () => {
    expect(await readTie('g-all', false)).toEqual([...GSI_ASC].reverse())
  })
})

// ── Ties by rule ───────────────────────────────────────────────────────────
//
// Captured in eu-west-2 and us-west-2, 2026-11-30, on two fresh tables in each
// region written in different orders, with 20 to 24 tied rows per index key.
//
// An index sorts by its own key first. Rows that share that key are told apart
// by the table key attributes the index key does not already hold:
//
// - One attribute left out (a GSI on (attribute, table sort key) leaves the
//   table partition key; a GSI or LSI on the table partition key leaves the
//   table sort key; any GSI on a table with no sort key leaves the partition
//   key). The ties come back ordered by that attribute, and the order is the
//   one a Scan walks partitions keyed on the same values in - not the order of
//   the values themselves, even where the attribute is the table sort key. It
//   holds for String, Number and Binary keys.
// - Both attributes left out (a GSI naming neither table key). The ties come
//   back in one fixed order that does not group by partition key or by sort
//   key. Every index that leaves both out returns the same order, whatever its
//   name, key attributes or projection, and with or without an index sort key.
//
// In every case descending is the exact reverse of ascending, and a paged walk
// returns the unpaged order. Rewriting a row does not move it.
//
// The tests take the partition order from a Scan rather than from a literal
// list, so what they pin is the rule and not one set of values.

type Row = Record<string, AttributeValue>
type KeyType = 'S' | 'N' | 'B'

interface TieTable {
  name: string
  pk: KeyType
  sk?: KeyType
  /** Index name to [partition key, sort key]. Attributes other than pk and sk are Strings. */
  gsis: Record<string, [string, string?]>
  /** Index name to sort key. */
  lsis?: Record<string, string>
}

function tieTableInput(t: TieTable): CreateTableCommandInput {
  const types = new Map<string, KeyType>([['pk', t.pk]])
  if (t.sk) types.set('sk', t.sk)
  const keySchema = (hash: string, range?: string) => {
    for (const name of range ? [hash, range] : [hash]) if (!types.has(name)) types.set(name, 'S')
    return [
      { AttributeName: hash, KeyType: 'HASH' as const },
      ...(range ? [{ AttributeName: range, KeyType: 'RANGE' as const }] : []),
    ]
  }
  const projection = { Projection: { ProjectionType: 'ALL' as const } }
  const gsis = Object.entries(t.gsis).map(([IndexName, [hash, range]]) => ({
    IndexName,
    KeySchema: keySchema(hash, range),
    ...projection,
  }))
  const lsis = Object.entries(t.lsis ?? {}).map(([IndexName, range]) => ({
    IndexName,
    KeySchema: keySchema('pk', range),
    ...projection,
  }))
  return {
    TableName: t.name,
    BillingMode: 'PAY_PER_REQUEST',
    KeySchema: keySchema('pk', t.sk ? 'sk' : undefined),
    GlobalSecondaryIndexes: gsis,
    ...(lsis.length ? { LocalSecondaryIndexes: lsis } : {}),
    AttributeDefinitions: [...types].map(([AttributeName, AttributeType]) => ({ AttributeName, AttributeType })),
  }
}

const S = (v: string): AttributeValue => ({ S: v })
const N = (v: string): AttributeValue => ({ N: v })
const B = (hex: string): AttributeValue => ({ B: Buffer.from(hex, 'hex') })

/** A key attribute of any key type as text, so rows compare as strings. */
function text(v: AttributeValue | undefined): string {
  if (v?.S !== undefined) return v.S
  if (v?.N !== undefined) return v.N
  if (v?.B !== undefined) return Buffer.from(v.B).toString('hex')
  return ''
}
const pks = (rows: Row[]) => rows.map((r) => text(r.pk))
const sks = (rows: Row[]) => rows.map((r) => text(r.sk))
const keys = (rows: Row[]) => rows.map((r) => `${text(r.pk)}|${text(r.sk)}`)

/**
 * A fixed write order that is neither the order the rows are listed in nor the
 * order any read returns them in, so write order cannot pass for the tie order.
 */
function scrambled<T>(rows: T[], stride: number): T[] {
  return rows.map((_, i) => rows[(i * stride + 3) % rows.length])
}

interface Walk {
  rows: Row[]
  pageSizes: number[]
  lastKeys: Row[]
}

/** Every page of a Query, in order. */
async function queryWalk(input: QueryCommandInput): Promise<Walk> {
  const walk: Walk = { rows: [], pageSizes: [], lastKeys: [] }
  let ExclusiveStartKey: Row | undefined
  do {
    const res = await ddb.send(new QueryCommand({ ...input, ExclusiveStartKey }))
    walk.rows.push(...(res.Items ?? []))
    walk.pageSizes.push((res.Items ?? []).length)
    ExclusiveStartKey = res.LastEvaluatedKey
    if (ExclusiveStartKey) walk.lastKeys.push(ExclusiveStartKey)
    // A walk that never ends is a failure, not a hang.
    expect(walk.pageSizes.length).toBeLessThanOrEqual(60)
  } while (ExclusiveStartKey)
  return walk
}

/** Every row of a Scan, in order. */
async function scanRows(input: ScanCommandInput): Promise<Row[]> {
  const rows: Row[] = []
  let ExclusiveStartKey: Row | undefined
  let pages = 0
  do {
    const res = await ddb.send(new ScanCommand({ ...input, ExclusiveStartKey }))
    rows.push(...(res.Items ?? []))
    ExclusiveStartKey = res.LastEvaluatedKey
    expect(++pages).toBeLessThanOrEqual(60)
  } while (ExclusiveStartKey)
  return rows
}

/** The rows of one index partition, as a Query input. */
function tied(
  TableName: string,
  IndexName: string,
  hash: string,
  value: AttributeValue,
  extra: Partial<QueryCommandInput> = {},
): QueryCommandInput {
  return {
    TableName,
    IndexName,
    KeyConditionExpression: '#h = :h',
    ExpressionAttributeNames: { '#h': hash },
    ExpressionAttributeValues: { ':h': value },
    ...extra,
  }
}

async function writeAndSettle(
  t: TieTable,
  items: Row[],
  partitions: [index: string, hash: string, value: AttributeValue, count: number][],
): Promise<void> {
  await ddb.send(new CreateTableCommand(tieTableInput(t)))
  await waitUntilActive(t.name)
  for (const Item of items) await ddb.send(new PutItemCommand({ TableName: t.name, Item }))
  // Each index fills on its own, and one read part-way through returns a
  // subset in the right order, which would read as a wrong order.
  for (const [indexName, name, value, expectedCount] of partitions) {
    await waitForGsiConsistency({ tableName: t.name, indexName, partitionKey: { name, value }, expectedCount })
  }
}

// Twelve values whose order as strings, in UTF-8 or UTF-16, is easy to tell
// from any other: mixed lengths, shared prefixes, digits, both cases, and
// characters outside ASCII including a private-use one and one beyond the
// basic plane.
const VALUES = [
  'a', 'b', 'aa', 'B', '10', '9', 'user#1', 'user#10',
  'é', '', '\u{1f600}', 'longer-string-with-many-chars-0001',
]
const NUMBERS = ['0', '1', '-1', '2', '10', '9', '1.5', '-1.5', '0.01', '123456789', '-0.5', '100']
const BYTES = ['00', '01', '7f', '80', 'ff', '0000', '0001', '0100', 'ff00', '61', '6162', 'deadbeef']
const LIMITS = [1, 2, 3, 5]

// String keys. Group `byPk` holds twelve partitions with one sort key, so a
// tie on (g, sk) is broken by the table partition key. Group `bySk` holds one
// partition with twelve sort keys, so a tie on the table partition key is
// broken by the table sort key. Both groups use the same twelve values, which
// is what lets a Scan of the first give the expected order for the second.
const keysTable: TieTable = {
  name: uniqueTableName('tieOrderKeys'),
  pk: 'S',
  sk: 'S',
  gsis: { 'g-sk': ['g', 'sk'], 'g-only': ['g'], 'g-r': ['g', 'r'], 'pk-only': ['pk'], 'pk-r': ['pk', 'r'] },
  lsis: { 'l-one': 'l' },
}
const LONE = 'lone-partition'
const keysItems: Row[] = scrambled(
  [
    ...VALUES.map((v) => ({ pk: S(v), sk: S('same'), g: S('byPk'), r: S('r'), l: S('t') })),
    ...VALUES.map((v) => ({ pk: S(LONE), sk: S(v), g: S('bySk'), r: S('r'), l: S('t') })),
  ],
  7,
)

// No sort key, so the table partition key is all any index can break a tie with.
const hashOnlyTable: TieTable = {
  name: uniqueTableName('tieOrderHashOnly'),
  pk: 'S',
  gsis: { 'g-only': ['g'], 'g-r': ['g', 'r'] },
}
const hashOnlyItems: Row[] = scrambled(VALUES.map((v) => ({ pk: S(v), g: S('tie'), r: S('r') })), 5)

// A Number partition key and a Binary sort key, in the same two groups. The
// `sk-only` index is there to be scanned: it is partitioned on the sort-key bytes.
const typedTable: TieTable = {
  name: uniqueTableName('tieOrderTyped'),
  pk: 'N',
  sk: 'B',
  gsis: { 'g-sk': ['g', 'sk'], 'pk-only': ['pk'], 'sk-only': ['sk'] },
}
const LONE_NUMBER = '424242'
const typedItems: Row[] = scrambled(
  [
    ...NUMBERS.map((v) => ({ pk: N(v), sk: B('aa'), g: S('byPk') })),
    ...BYTES.map((v) => ({ pk: N(LONE_NUMBER), sk: B(v), g: S('bySk') })),
  ],
  7,
)

let keysReady: Promise<void> = Promise.resolve()
let hashOnlyReady: Promise<void> = Promise.resolve()
let typedReady: Promise<void> = Promise.resolve()

// All three tables are started together and each describe awaits its own, for
// the reason given above the first table's hooks.
beforeAll(() => {
  const count = VALUES.length
  keysReady = writeAndSettle(keysTable, keysItems, [
    ['g-sk', 'g', S('byPk'), count],
    ['g-only', 'g', S('byPk'), count],
    ['g-only', 'g', S('bySk'), count],
    ['g-r', 'g', S('byPk'), count],
    ['g-r', 'g', S('bySk'), count],
    ['pk-only', 'pk', S(LONE), count],
    ['pk-r', 'pk', S(LONE), count],
  ])
  hashOnlyReady = writeAndSettle(hashOnlyTable, hashOnlyItems, [
    ['g-only', 'g', S('tie'), count],
    ['g-r', 'g', S('tie'), count],
  ])
  typedReady = writeAndSettle(typedTable, typedItems, [
    ['g-sk', 'g', S('byPk'), count],
    ['pk-only', 'pk', N(LONE_NUMBER), count],
    ['sk-only', 'sk', B('aa'), count],
    ...BYTES.map((v): [string, string, AttributeValue, number] => ['sk-only', 'sk', B(v), 1]),
  ])
  for (const ready of [keysReady, hashOnlyReady, typedReady]) ready.catch(() => {})
})

afterAll(async () => {
  await Promise.all([keysTable, hashOnlyTable, typedTable].map((t) => deleteTable(t.name)))
})

describe('Query - index ties broken by one table key attribute', { tags: ['query', 'data-plane', 'gsi', 'lsi'] }, () => {
  const TableName = keysTable.name

  beforeEach(async () => {
    await keysReady
  })

  /** The twelve values in the order a Scan of the table walks the partitions keyed on them. */
  async function partitionOrder(): Promise<string[]> {
    const walked = pks((await scanRows({ TableName, ConsistentRead: true })).filter((r) => r.g?.S === 'byPk'))
    expect([...walked].sort()).toEqual([...VALUES].sort())
    return walked
  }

  // [title, index, partition key attribute, whether the index is the LSI]
  const BY_SORT_KEY: [string, string, string, boolean][] = [
    ['a GSI on the table partition key', 'pk-only', 'pk', false],
    ['a GSI on the table partition key and another attribute', 'pk-r', 'pk', false],
    ['an LSI', 'l-one', 'pk', true],
  ]

  it('orders rows tied on a GSI of (attribute, table sort key) by partition key, as a Scan walks the partitions', async () => {
    const rows = (await queryWalk(tied(TableName, 'g-sk', 'g', S('byPk')))).rows
    expect(pks(rows)).toEqual(await partitionOrder())
  })

  it.each(BY_SORT_KEY)(
    'orders rows tied on %s by sort key, as a Scan walks partitions keyed on the same values',
    async (_title, index, hash, lsi) => {
      const rows = (await queryWalk(tied(TableName, index, hash, S(LONE), { ConsistentRead: lsi }))).rows
      expect(sks(rows)).toEqual(await partitionOrder())
    },
  )

  it.each([['a GSI of (attribute, table sort key)', 'g-sk', 'g', 'byPk'], ...BY_SORT_KEY.map(([t, i, h]) => [t, i, h, LONE])])(
    'returns the exact reverse descending - %s',
    async (_title, index, hash, value) => {
      const ascending = keys((await queryWalk(tied(TableName, index, hash, S(value)))).rows)
      const descending = keys((await queryWalk(tied(TableName, index, hash, S(value), { ScanIndexForward: false }))).rows)
      expect(ascending).toHaveLength(VALUES.length)
      expect(descending).toEqual([...ascending].reverse())
    },
  )

  // ported from aws-emulator-evaluation-suite: dynamodb/gsi-query-paging-over-tied-index-keys-matches-unpaged-read
  it('walks GSI ties in the unpaged order at every page size, in both directions', async () => {
    for (const ScanIndexForward of [true, false]) {
      const read = tied(TableName, 'g-sk', 'g', S('byPk'), { ScanIndexForward })
      const unpaged = keys((await queryWalk(read)).rows)
      expect(keys((await queryWalk(read)).rows)).toEqual(unpaged)
      for (const Limit of LIMITS) {
        const walk = await queryWalk({ ...read, Limit })
        expect(keys(walk.rows)).toEqual(unpaged)
        expect(Math.max(...walk.pageSizes)).toBeLessThanOrEqual(Limit)
        expect(walk.pageSizes.length).toBeGreaterThanOrEqual(Math.ceil(VALUES.length / Limit))
        for (const lastKey of walk.lastKeys) expect(Object.keys(lastKey).sort()).toEqual(['g', 'pk', 'sk'])
      }
    }
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/lsi-query-pagination-over-tied-index-sort-key
  it('walks LSI ties in the unpaged order at every page size, in both directions', async () => {
    for (const ScanIndexForward of [true, false]) {
      const read = tied(TableName, 'l-one', 'pk', S(LONE), { ScanIndexForward, ConsistentRead: true })
      const unpaged = keys((await queryWalk(read)).rows)
      for (const Limit of LIMITS) {
        const walk = await queryWalk({ ...read, Limit })
        expect(keys(walk.rows)).toEqual(unpaged)
        expect(Math.max(...walk.pageSizes)).toBeLessThanOrEqual(Limit)
        expect(walk.pageSizes.length).toBeGreaterThanOrEqual(Math.ceil(VALUES.length / Limit))
        for (const lastKey of walk.lastKeys) expect(Object.keys(lastKey).sort()).toEqual(['l', 'pk', 'sk'])
      }
    }
  })
})

describe('Query - index ties broken by both table key attributes', { tags: ['query', 'data-plane', 'gsi'] }, () => {
  const TableName = keysTable.name
  // The two index partitions: rows that differ in partition key only, and
  // rows that differ in sort key only.
  const GROUPS: [string, string, string[]][] = [
    ['rows in different partitions', 'byPk', VALUES.map((v) => `${v}|same`)],
    ['rows in one partition', 'bySk', VALUES.map((v) => `${LONE}|${v}`)],
  ]

  beforeEach(async () => {
    await keysReady
  })

  it.each(GROUPS)('returns %s in one order with and without an index sort key', async (_title, group, all) => {
    const hashOnly = keys((await queryWalk(tied(TableName, 'g-only', 'g', S(group)))).rows)
    const withSortKey = keys((await queryWalk(tied(TableName, 'g-r', 'g', S(group)))).rows)
    expect([...hashOnly].sort()).toEqual([...all].sort())
    expect(withSortKey).toEqual(hashOnly)
  })

  it.each(GROUPS)('returns %s in the exact reverse descending', async (_title, group) => {
    for (const index of ['g-only', 'g-r']) {
      const ascending = keys((await queryWalk(tied(TableName, index, 'g', S(group)))).rows)
      const descending = keys((await queryWalk(tied(TableName, index, 'g', S(group), { ScanIndexForward: false }))).rows)
      expect(ascending).toHaveLength(VALUES.length)
      expect(descending).toEqual([...ascending].reverse())
    }
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/gsi-query-paging-over-tied-index-keys-matches-unpaged-read
  it.each(GROUPS)('walks %s in the unpaged order at every page size, in both directions', async (_title, group) => {
    for (const index of ['g-only', 'g-r']) {
      for (const ScanIndexForward of [true, false]) {
        const read = tied(TableName, index, 'g', S(group), { ScanIndexForward })
        const unpaged = keys((await queryWalk(read)).rows)
        expect(keys((await queryWalk(read)).rows)).toEqual(unpaged)
        for (const Limit of LIMITS) {
          const walk = await queryWalk({ ...read, Limit })
          expect(keys(walk.rows)).toEqual(unpaged)
          expect(Math.max(...walk.pageSizes)).toBeLessThanOrEqual(Limit)
        }
      }
    }
  })
})

describe('Query - index ties on a table with no sort key', { tags: ['query', 'data-plane', 'gsi'] }, () => {
  const TableName = hashOnlyTable.name
  const INDEXES: [string, string][] = [
    ['a GSI with no sort key', 'g-only'],
    ['a GSI with a sort key', 'g-r'],
  ]

  beforeEach(async () => {
    await hashOnlyReady
  })

  it.each(INDEXES)('returns rows tied on %s in the order a Scan of the table returns them', async (_title, index) => {
    const scanned = pks(await scanRows({ TableName, ConsistentRead: true }))
    expect([...scanned].sort()).toEqual([...VALUES].sort())
    expect(pks((await queryWalk(tied(TableName, index, 'g', S('tie')))).rows)).toEqual(scanned)
  })

  it.each(INDEXES)('returns rows tied on %s in the exact reverse descending', async (_title, index) => {
    const ascending = pks((await queryWalk(tied(TableName, index, 'g', S('tie')))).rows)
    const descending = pks((await queryWalk(tied(TableName, index, 'g', S('tie'), { ScanIndexForward: false }))).rows)
    expect(ascending).toHaveLength(VALUES.length)
    expect(descending).toEqual([...ascending].reverse())
  })
})

describe('Query - index ties broken by a Number or Binary table key', { tags: ['query', 'data-plane', 'gsi'] }, () => {
  const TableName = typedTable.name

  beforeEach(async () => {
    await typedReady
  })

  it('orders ties by a Number partition key as a Scan walks the partitions', async () => {
    const scanned = pks((await scanRows({ TableName, ConsistentRead: true })).filter((r) => r.g?.S === 'byPk'))
    expect(scanned).toHaveLength(NUMBERS.length)
    expect(pks((await queryWalk(tied(TableName, 'g-sk', 'g', S('byPk')))).rows)).toEqual(scanned)
  })

  it('orders ties by a Binary sort key as a Scan walks partitions keyed on the same bytes', async () => {
    const scanned = sks((await scanRows({ TableName, IndexName: 'sk-only' })).filter((r) => r.g?.S === 'bySk'))
    expect([...scanned].sort()).toEqual([...BYTES].sort())
    expect(sks((await queryWalk(tied(TableName, 'pk-only', 'pk', N(LONE_NUMBER)))).rows)).toEqual(scanned)
  })

  it.each([
    ['a Number partition key', 'g-sk', 'g', S('byPk')],
    ['a Binary sort key', 'pk-only', 'pk', N(LONE_NUMBER)],
  ] as [string, string, string, AttributeValue][])('returns ties broken by %s in the exact reverse descending', async (_title, index, hash, value) => {
    const ascending = keys((await queryWalk(tied(TableName, index, hash, value))).rows)
    const descending = keys((await queryWalk(tied(TableName, index, hash, value, { ScanIndexForward: false }))).rows)
    expect(ascending).toHaveLength(NUMBERS.length)
    expect(descending).toEqual([...ascending].reverse())
  })
})
