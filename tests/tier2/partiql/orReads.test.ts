import { ExecuteStatementCommand, PutItemCommand } from '@aws-sdk/client-dynamodb'
import type { AttributeValue } from '@aws-sdk/client-dynamodb'
import { ddb } from '../../../src/client.js'
import { declinesPartiql, probeSupport, skipIfDeclined, SUPPORTED, type ProbeOutcome } from '../../../src/probe.js'
import {
  declareTables,
  compositeTableDef,
  compositeNTableDef,
  cleanupItems,
  waitForReadsToSettle,
  expectDynamoError,
} from '../../../src/helpers.js'

declareTables(compositeTableDef, compositeNTableDef)

// How a PartiQL SELECT whose OR branches stay in one partition pages under
// `Limit`. Captured in eu-west-2 and us-east-1, 2026-11-03 to 2026-11-05. Every
// full page sequence pinned here (items, token and cost on each page) gave the
// same answer on every walk in both regions. Where a page ends
// inside an open range DynamoDB sometimes keeps the token for one more, empty
// page and sometimes doesn't, so those reads assert only the rows walked.
//
// Items are a few bytes each, so an eventually consistent page costs half a
// unit for each key it reads and the sums below are exact. Each scenario group
// has a partition of its own.

const T = compositeTableDef.name
const TN = compositeNTableDef.name

/** Four small rows, `row-1` to `row-4`, with `x` set to 1 to 4. */
const fourRows = (pk: string) =>
  [1, 2, 3, 4].map((n) => ({ pk: { S: pk }, sk: { S: `row-${n}` }, x: { N: String(n) } }))

/** Three small rows, `row-1` to `row-3`, with `x` set to 1 to 3. */
const threeRows = (pk: string) => fourRows(pk).slice(0, 3)

const KEYS = 'or-page-keys'
const MISSING = 'or-page-missing'
const SINGLE = 'or-page-single'
const IN = 'or-page-in'
const BOUNDS = 'or-page-bounds'
const UNION = 'or-page-union'
const NUMBERS = 'or-page-numbers'

const TABLE_ITEMS: Record<string, AttributeValue>[] = [
  ...fourRows(KEYS),
  ...fourRows(MISSING),
  ...fourRows(SINGLE),
  ...fourRows(IN),
  ...threeRows(BOUNDS),
  ...threeRows(UNION),
]
const NUMBER_ITEMS: Record<string, AttributeValue>[] = ['-1', '1.5', '2', '10'].map((n) => ({
  pk: { S: NUMBERS }, sk: { N: n },
}))

interface Page { items: string[]; token: boolean; cu: number | undefined }

const page = (items: string[], token: boolean, cu: number): Page => ({ items, token, cu })

/** More pages than any read here needs, so a token that never ends still stops. */
const MAX_PAGES = 8

/** Walk a statement page by page, recording each page's sort keys, token and cost. */
async function walk(
  Statement: string,
  opts: { Limit?: number; Parameters?: AttributeValue[] } = {},
): Promise<Page[]> {
  const pages: Page[] = []
  let NextToken: string | undefined
  for (let i = 0; i < MAX_PAGES; i++) {
    const res = await ddb.send(new ExecuteStatementCommand({
      Statement, ...opts, NextToken, ReturnConsumedCapacity: 'TOTAL',
    }))
    pages.push({
      items: (res.Items ?? []).map((it) => it.sk.S ?? it.sk.N!),
      token: res.NextToken !== undefined,
      cu: res.ConsumedCapacity?.CapacityUnits,
    })
    NextToken = res.NextToken
    if (!NextToken) break
  }
  return pages
}

/** Every row a walk returned, in sort order, duplicates kept. */
const rowsWalked = (pages: Page[]) => pages.flatMap((p) => p.items).sort()

/** Wait until eventually consistent reads of a partition see all its rows. */
const settle = (tableName: string, pk: string, expectedCount: number) =>
  waitForReadsToSettle({ tableName, partitionKey: { name: 'pk', value: { S: pk } }, expectedCount })

describe('PartiQL - OR reads in one partition: paging', { tags: ['partiql', 'data-plane'] }, () => {
  let supported = true
  let probe: ProbeOutcome = SUPPORTED
  let settled: Promise<unknown> = Promise.resolve()

  beforeAll(async () => {
    // The same canary the other PartiQL files run: a target signalling the
    // operation is unimplemented skips rather than failing every case.
    probe = await probeSupport(async () => {
      await ddb.send(new ExecuteStatementCommand({
        Statement: `SELECT * FROM "${T}" WHERE pk = 'partiql-or-reads-canary'`,
      }))
    }, { declines: declinesPartiql })
    supported = probe.kind === 'supported'
    if (!supported) return
    for (const Item of TABLE_ITEMS) await ddb.send(new PutItemCommand({ TableName: T, Item }))
    for (const Item of NUMBER_ITEMS) await ddb.send(new PutItemCommand({ TableName: TN, Item }))
    // Started here and awaited before each case, so reads that never settle
    // fail every case as a failed observation instead of skipping them all.
    settled = Promise.all([
      ...[KEYS, MISSING, SINGLE, IN].map((pk) => settle(T, pk, 4)),
      ...[BOUNDS, UNION].map((pk) => settle(T, pk, 3)),
      settle(TN, NUMBERS, 4),
    ])
    settled.catch(() => {})
  })

  beforeEach(async (ctx) => {
    skipIfDeclined(ctx, probe)
    await settled
  })

  afterAll(async () => {
    await cleanupItems(T, TABLE_ITEMS.map(({ pk, sk }) => ({ pk, sk })))
    await cleanupItems(TN, NUMBER_ITEMS)
  })

  // A read of a fixed set of keys ends on the page that returns the last key.
  describe('a set of sort keys ends on its last key', () => {
    const P = KEYS

    it.each([
      ['one OR of sort-key equalities', `pk = '${P}' AND (sk = 'row-1' OR sk = 'row-2')`, undefined],
      ['two branches that each name the partition key', `(pk = '${P}' AND sk = 'row-1') OR (pk = '${P}' AND sk = 'row-2')`, undefined],
      ['parameters', `pk = ? AND (sk = ? OR sk = ?)`, [{ S: P }, { S: 'row-1' }, { S: 'row-2' }]],
    ])('two keys under Limit 1 take two pages, the second with no token, written as %s', async (_label, where, Parameters) => {
      expect(await walk(`SELECT * FROM "${T}" WHERE ${where}`, { Limit: 1, Parameters })).toEqual([
        page(['row-1'], true, 0.5),
        page(['row-2'], false, 0.5),
      ])
    })

    it.each([2, 3])('two keys under Limit %i come back on one page with no token', async (Limit) => {
      const pages = await walk(`SELECT * FROM "${T}" WHERE pk = '${P}' AND (sk = 'row-1' OR sk = 'row-2')`, { Limit })
      expect(pages.map(({ items, token }) => ({ items, token }))).toEqual([
        { items: ['row-1', 'row-2'], token: false },
      ])
    })

    it('three keys under Limit 2 take two pages, the second with no token', async () => {
      expect(await walk(
        `SELECT * FROM "${T}" WHERE pk = '${P}' AND (sk = 'row-1' OR sk = 'row-2' OR sk = 'row-3')`,
        { Limit: 2 },
      )).toEqual([
        page(['row-1', 'row-2'], true, 1),
        page(['row-3'], false, 0.5),
      ])
    })

    it('two keys read descending return the higher key first and end on the lower', async () => {
      expect(await walk(
        `SELECT * FROM "${T}" WHERE pk = '${P}' AND (sk = 'row-1' OR sk = 'row-2') ORDER BY sk DESC`,
        { Limit: 1 },
      )).toEqual([
        page(['row-2'], true, 0.5),
        page(['row-1'], false, 0.5),
      ])
    })

    it('two keys with a row between them read descending skip that row', async () => {
      expect(await walk(
        `SELECT * FROM "${T}" WHERE pk = '${P}' AND (sk = 'row-1' OR sk = 'row-3') ORDER BY sk DESC`,
        { Limit: 1 },
      )).toEqual([
        page(['row-3'], true, 0.5),
        page(['row-1'], false, 0.5),
      ])
    })
  })

  describe('number sort keys', () => {
    it.each([
      ['1.5 and 10', `sk = 1.5 OR sk = 10`, ['1.5', '10']],
      ['-1 and 1.5', `sk = -1 OR sk = 1.5`, ['-1', '1.5']],
    ])('keys %s under Limit 1 take two pages, the second with no token', async (_label, keys, [first, second]) => {
      expect(await walk(`SELECT * FROM "${TN}" WHERE pk = '${NUMBERS}' AND (${keys})`, { Limit: 1 })).toEqual([
        page([first], true, 0.5),
        page([second], false, 0.5),
      ])
    })
  })

  // Every requested key is charged half a unit whether or not it exists, on
  // the page that reaches it.
  describe('a missing key', () => {
    const P = MISSING

    it.each([
      ['ascending', `sk = 'row-1' OR sk = 'row-9'`, '', 'row-1'],
      ['descending', `sk = 'row-0' OR sk = 'row-2'`, ' ORDER BY sk DESC', 'row-2'],
    ])('a missing last key keeps the token for an empty half-unit page, %s', async (_label, keys, order, found) => {
      expect(await walk(`SELECT * FROM "${T}" WHERE pk = '${P}' AND (${keys})${order}`, { Limit: 1 })).toEqual([
        page([found], true, 0.5),
        page([], false, 0.5),
      ])
    })

    it.each([
      ['ascending', `sk = 'row-0' OR sk = 'row-2'`, '', 'row-2'],
      ['descending', `sk = 'row-1' OR sk = 'row-9'`, ' ORDER BY sk DESC', 'row-1'],
    ])('a missing first key gives one page with no token, charged for both keys, %s', async (_label, keys, order, found) => {
      expect(await walk(`SELECT * FROM "${T}" WHERE pk = '${P}' AND (${keys})${order}`, { Limit: 1 })).toEqual([
        page([found], false, 1),
      ])
    })

    it.each([
      ['ascending', '', ['row-1', 'row-2']],
      ['descending', ' ORDER BY sk DESC', ['row-2', 'row-1']],
    ])('a missing key between two found ones is charged on the second page, %s', async (_label, order, [first, second]) => {
      expect(await walk(
        `SELECT * FROM "${T}" WHERE pk = '${P}' AND (sk = 'row-1' OR sk = 'row-15' OR sk = 'row-2')${order}`,
        { Limit: 1 },
      )).toEqual([
        page([first], true, 0.5),
        page([second], false, 1),
      ])
    })
  })

  describe('a single key', () => {
    const P = SINGLE

    it.each([
      ['a full key', `pk = '${P}' AND sk = 'row-1'`, ['row-1']],
      ['a full key with a filter', `pk = '${P}' AND sk = 'row-1' AND x = 1`, ['row-1']],
      ['a single key read descending', `pk = '${P}' AND sk = 'row-2' ORDER BY sk DESC`, ['row-2']],
      ['a missing single key', `pk = '${P}' AND sk = 'row-9'`, []],
    ])('%s under Limit 1 gives one page with no token', async (_label, where, items) => {
      expect(await walk(`SELECT * FROM "${T}" WHERE ${where}`, { Limit: 1 })).toEqual([
        page(items, false, 0.5),
      ])
    })
  })

  // A sort-key IN pages the way the equivalent OR does.
  describe('a sort-key IN', () => {
    const P = IN

    it('two found keys under Limit 1 take two pages, the second with no token', async () => {
      expect(await walk(`SELECT * FROM "${T}" WHERE pk = '${P}' AND sk IN ['row-1', 'row-3']`, { Limit: 1 })).toEqual([
        page(['row-1'], true, 0.5),
        page(['row-3'], false, 0.5),
      ])
    })

    it('a missing last key keeps the token for an empty half-unit page', async () => {
      expect(await walk(`SELECT * FROM "${T}" WHERE pk = '${P}' AND sk IN ['row-1', 'row-9']`, { Limit: 1 })).toEqual([
        page(['row-1'], true, 0.5),
        page([], false, 0.5),
      ])
    })

    it('read descending returns the higher key first', async () => {
      expect(await walk(
        `SELECT * FROM "${T}" WHERE pk = '${P}' AND sk IN ['row-1', 'row-3'] ORDER BY sk DESC`,
        { Limit: 1 },
      )).toEqual([
        page(['row-3'], true, 0.5),
        page(['row-1'], false, 0.5),
      ])
    })
  })

  // A page that ends on a closed bound ends the read, even with rows beyond
  // the bound. A branch the read hasn't reached yet holds the token.
  describe('ranges with closed bounds', () => {
    const P = BOUNDS

    it.each([
      ['BETWEEN under Limit 1', `sk BETWEEN 'row-1' AND 'row-2'`, 1, [page(['row-1'], true, 0.5), page(['row-2'], false, 0.5)]],
      ['<= under Limit 2', `sk <= 'row-2'`, 2, [page(['row-1', 'row-2'], false, 0.5)]],
      ['BETWEEN over three rows under Limit 3', `sk BETWEEN 'row-1' AND 'row-3'`, 3, [page(['row-1', 'row-2', 'row-3'], false, 0.5)]],
      ['>= read descending under Limit 1', `sk >= 'row-2' ORDER BY sk DESC`, 1, [page(['row-3'], true, 0.5), page(['row-2'], false, 0.5)]],
      [
        'a union of two closed ranges under Limit 1',
        `(sk BETWEEN 'row-0' AND 'row-1' OR sk BETWEEN 'row-3' AND 'row-3')`,
        1,
        [page(['row-1'], true, 0.5), page(['row-3'], false, 0.5)],
      ],
    ])('%s ends on the bound with no trailing empty page', async (_label, cond, Limit, expected) => {
      expect(await walk(`SELECT * FROM "${T}" WHERE pk = '${P}' AND ${cond}`, { Limit })).toEqual(expected)
    })

    it('an empty branch the read has not reached keeps the token for an empty page', async () => {
      expect(await walk(
        `SELECT * FROM "${T}" WHERE pk = '${P}' AND (sk BETWEEN 'row-0' AND 'row-1' OR sk BETWEEN 'x' AND 'y')`,
        { Limit: 1 },
      )).toEqual([
        page(['row-1'], true, 0.5),
        page([], false, 0.5),
      ])
    })
  })

  // These end inside an open range or on a non-key filter, where DynamoDB may
  // or may not add an empty last page. The rows walked and that the walk ends
  // are pinned, not how many pages it takes.
  describe('reads whose last page varies', () => {
    const P = UNION

    it.each([
      ['two open ranges under Limit 1', `(sk < 'row-2' OR sk > 'row-2')`, 1, ['row-1', 'row-3']],
      ['an equality and an open range under Limit 1', `(sk = 'row-1' OR sk > 'row-2')`, 1, ['row-1', 'row-3']],
      ['an OR filter on a non-key attribute under Limit 2', `(x = 1 OR x = 2)`, 2, ['row-1', 'row-2']],
    ])('%s returns exactly its rows across the walk', async (_label, cond, Limit, expected) => {
      const pages = await walk(`SELECT * FROM "${T}" WHERE pk = '${P}' AND ${cond}`, { Limit })
      // However many pages it takes, the walk has to end.
      expect(pages.at(-1)?.token).toBe(false)
      expect(rowsWalked(pages)).toEqual(expected)
    })
  })
})

// OR branches that each name a whole key, or a range of one partition, and may
// name different partitions. Captured in eu-west-2 and us-west-2, 2026-11-30,
// with the same answer on every read and every walk.
//
// The rows come back in the order of their partition key values, compared byte
// by byte, and by sort key inside a partition. That is neither the order the
// branches are written in nor the order a Scan returns the partitions in. Each
// key is charged as a read of its own, found or not: half a unit eventually
// consistent and one unit under ConsistentRead with rows this small.
describe('PartiQL - OR branches that each name a whole key', { tags: ['partiql', 'data-plane'] }, () => {
  let supported = true
  let probe: ProbeOutcome = SUPPORTED
  let settled: Promise<unknown> = Promise.resolve()

  // Named so that byte order (0, B, a, z) is not alphabetical order ignoring
  // case, and is not the order any statement below lists them in.
  const ZERO = 'or-key-0'
  const UPPER = 'or-key-B'
  const LOWER = 'or-key-a'
  const LAST = 'or-key-z'
  const ITEMS: Record<string, AttributeValue>[] = [ZERO, UPPER, LOWER, LAST].flatMap(fourRows)

  interface KeyPage { rows: string[]; token: boolean; cu: number | undefined }
  const keyPage = (rows: string[], token: boolean, cu: number): KeyPage => ({ rows, token, cu })

  /** Walk a statement page by page, recording each page's rows as `pk/sk`, in the order returned. */
  async function walkKeys(
    where: string,
    opts: { Limit?: number; Parameters?: AttributeValue[]; ConsistentRead?: boolean } = {},
  ): Promise<KeyPage[]> {
    const pages: KeyPage[] = []
    let NextToken: string | undefined
    for (let i = 0; i < MAX_PAGES; i++) {
      const res = await ddb.send(new ExecuteStatementCommand({
        Statement: `SELECT * FROM "${T}" WHERE ${where}`, ...opts, NextToken, ReturnConsumedCapacity: 'TOTAL',
      }))
      pages.push({
        rows: (res.Items ?? []).map((it) => `${it.pk.S}/${it.sk.S}`),
        token: res.NextToken !== undefined,
        cu: res.ConsumedCapacity?.CapacityUnits,
      })
      NextToken = res.NextToken
      if (!NextToken) break
    }
    return pages
  }

  const key = (pk: string, sk: string) => `(pk = '${pk}' AND sk = '${sk}')`
  const IN_KEY_ORDER = [`${ZERO}/row-1`, `${UPPER}/row-1`, `${LOWER}/row-1`, `${LAST}/row-1`]

  beforeAll(async () => {
    // The same canary the other PartiQL files run: a target signalling the
    // operation is unimplemented skips rather than failing every case.
    probe = await probeSupport(async () => {
      await ddb.send(new ExecuteStatementCommand({
        Statement: `SELECT * FROM "${T}" WHERE pk = 'partiql-or-keys-canary'`,
      }))
    }, { declines: declinesPartiql })
    supported = probe.kind === 'supported'
    if (!supported) return
    for (const Item of ITEMS) await ddb.send(new PutItemCommand({ TableName: T, Item }))
    settled = Promise.all([ZERO, UPPER, LOWER, LAST].map((pk) => settle(T, pk, 4)))
    settled.catch(() => {})
  })

  beforeEach(async (ctx) => {
    skipIfDeclined(ctx, probe)
    await settled
  })

  afterAll(async () => {
    await cleanupItems(T, ITEMS.map(({ pk, sk }) => ({ pk, sk })))
  })

  describe('in one partition', () => {
    it.each([
      ['the lower key first', `${key(LOWER, 'row-1')} OR ${key(LOWER, 'row-2')}`],
      ['the higher key first', `${key(LOWER, 'row-2')} OR ${key(LOWER, 'row-1')}`],
    ])('two keys come back in sort key order on one page, written with %s', async (_label, where) => {
      const rows = [`${LOWER}/row-1`, `${LOWER}/row-2`]
      expect(await walkKeys(where)).toEqual([keyPage(rows, false, 1)])
      expect(await walkKeys(where, { ConsistentRead: true })).toEqual([keyPage(rows, false, 2)])
    })

    it('ORDER BY the sort key DESC reverses them', async () => {
      expect(await walkKeys(`${key(LOWER, 'row-1')} OR ${key(LOWER, 'row-2')} ORDER BY sk DESC`)).toEqual([
        keyPage([`${LOWER}/row-2`, `${LOWER}/row-1`], false, 1),
      ])
    })
  })

  describe('across partitions', () => {
    it.each([
      ['in one order', [LAST, LOWER, ZERO, UPPER]],
      ['in another order', [UPPER, LAST, LOWER, ZERO]],
    ])('four keys come back in partition key order, with the branches %s', async (_label, order) => {
      const where = order.map((pk) => key(pk, 'row-1')).join(' OR ')
      expect(await walkKeys(where)).toEqual([keyPage(IN_KEY_ORDER, false, 2)])
      expect(await walkKeys(where, { ConsistentRead: true })).toEqual([keyPage(IN_KEY_ORDER, false, 4)])
    })

    it('the same keys given as parameters come back in the same order', async () => {
      const order = [LAST, LOWER, ZERO, UPPER]
      expect(await walkKeys(
        order.map(() => '(pk = ? AND sk = ?)').join(' OR '),
        { Parameters: order.flatMap((pk) => [{ S: pk }, { S: 'row-1' }]) },
      )).toEqual([keyPage(IN_KEY_ORDER, false, 2)])
    })

    it('a partition key IN beside one sort key reads the same keys in the same order', async () => {
      const where = `pk IN ['${LAST}', '${LOWER}', '${ZERO}', '${UPPER}'] AND sk = 'row-1'`
      expect(await walkKeys(where)).toEqual([keyPage(IN_KEY_ORDER, false, 2)])
      expect(await walkKeys(where, { ConsistentRead: true })).toEqual([keyPage(IN_KEY_ORDER, false, 4)])
    })

    it('a partition key IN beside a sort key IN reads every pair, partition by partition', async () => {
      const where = `pk IN ['${LAST}', '${ZERO}'] AND sk IN ['row-2', 'row-1']`
      const rows = [`${ZERO}/row-1`, `${ZERO}/row-2`, `${LAST}/row-1`, `${LAST}/row-2`]
      expect(await walkKeys(where)).toEqual([keyPage(rows, false, 2)])
      expect(await walkKeys(where, { ConsistentRead: true })).toEqual([keyPage(rows, false, 4)])
    })

    it('a key that finds nothing is charged like one that finds a row', async () => {
      const where = `${key(LAST, 'row-9')} OR ${key(ZERO, 'row-1')}`
      expect(await walkKeys(where)).toEqual([keyPage([`${ZERO}/row-1`], false, 1)])
      expect(await walkKeys(where, { ConsistentRead: true })).toEqual([keyPage([`${ZERO}/row-1`], false, 2)])
    })

    it('two keys that find nothing give one empty page with no token, even under Limit 1', async () => {
      const where = `${key(LAST, 'row-9')} OR ${key(ZERO, 'row-9')}`
      expect(await walkKeys(where)).toEqual([keyPage([], false, 1)])
      expect(await walkKeys(where, { Limit: 1 })).toEqual([keyPage([], false, 1)])
    })

    it('a range in each of two partitions returns the lower partition key first', async () => {
      const where = `(pk = '${LAST}' AND sk >= 'row-3') OR (pk = '${ZERO}' AND sk <= 'row-2')`
      const rows = [`${ZERO}/row-1`, `${ZERO}/row-2`, `${LAST}/row-3`, `${LAST}/row-4`]
      expect(await walkKeys(where)).toEqual([keyPage(rows, false, 1)])
      expect(await walkKeys(where, { ConsistentRead: true })).toEqual([keyPage(rows, false, 2)])
    })

    it('three keys under Limit 1 take a page each in partition key order, the last with no token', async () => {
      expect(await walkKeys(`${key(LAST, 'row-1')} OR ${key(ZERO, 'row-1')} OR ${key(LOWER, 'row-1')}`, { Limit: 1 })).toEqual([
        keyPage([`${ZERO}/row-1`], true, 0.5),
        keyPage([`${LOWER}/row-1`], true, 0.5),
        keyPage([`${LAST}/row-1`], false, 0.5),
      ])
    })

    it('four keys under Limit 3 take a page of three and a page of one', async () => {
      const where = [LAST, LOWER, ZERO, UPPER].map((pk) => key(pk, 'row-1')).join(' OR ')
      expect(await walkKeys(where, { Limit: 3 })).toEqual([
        keyPage(IN_KEY_ORDER.slice(0, 3), true, 1.5),
        keyPage(IN_KEY_ORDER.slice(3), false, 0.5),
      ])
    })

    it('a missing key in the last partition keeps the token for an empty half-unit page', async () => {
      expect(await walkKeys(`${key(LAST, 'row-9')} OR ${key(ZERO, 'row-1')}`, { Limit: 1 })).toEqual([
        keyPage([`${ZERO}/row-1`], true, 0.5),
        keyPage([], false, 0.5),
      ])
    })

    // A whole partition beside a single key of another. How many pages a
    // Limit takes, and what the last one costs, varied between walks, so only
    // the rows and their order are pinned.
    it('a whole partition beside one key of another returns the partition first when its key is lower', async () => {
      const where = `pk = '${ZERO}' OR ${key(LAST, 'row-2')}`
      const rows = [`${ZERO}/row-1`, `${ZERO}/row-2`, `${ZERO}/row-3`, `${ZERO}/row-4`, `${LAST}/row-2`]
      expect((await walkKeys(where)).flatMap((p) => p.rows)).toEqual(rows)
      const pages = await walkKeys(where, { Limit: 2 })
      expect(pages.at(-1)?.token).toBe(false)
      expect(pages.flatMap((p) => p.rows)).toEqual(rows)
    })

    // A sort order across partitions has to name the partition key.
    it('ORDER BY the sort key alone is refused', async () => {
      await expectDynamoError(
        () => walkKeys(`${key(ZERO, 'row-1')} OR ${key(LAST, 'row-1')} ORDER BY sk DESC`),
        'ValidationException',
      )
    })
  })
})
