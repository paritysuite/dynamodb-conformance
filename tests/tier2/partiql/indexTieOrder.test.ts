import { CreateTableCommand, ExecuteStatementCommand, PutItemCommand, QueryCommand } from '@aws-sdk/client-dynamodb'
import { ddb } from '../../../src/client.js'
import { declinesPartiql, probeSupport, skipIfDeclined, SUPPORTED, type ProbeOutcome } from '../../../src/probe.js'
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
// A PartiQL read of an index, LSI or GSI, returns rows tied on the index key in
// the same fixed order a Query of that index does. The order is not the table
// sort key and not write order, and ORDER BY on the tied key descending
// reverses it, as ScanIndexForward false does for a Query.
// tests/tier1/query/indexTieOrder.test.ts pins what the order is.
//
// A table of its own, created fresh, so the order is read from the key values
// and nothing else.

const tableName = uniqueTableName('tieOrderPartiql')

async function sortKeys(Statement: string): Promise<(string | undefined)[]> {
  const res = await ddb.send(new ExecuteStatementCommand({ Statement, ConsistentRead: true }))
  return (res.Items ?? []).map((i) => i.sk?.S)
}

// A GSI refuses ConsistentRead, so its reads go out without it, and only once
// the index holds all six tied rows: a read part-way through filling returns a
// subset in the right order and would read as a wrong order.
async function gsiSortKeys(Statement: string): Promise<(string | undefined)[]> {
  await waitForGsiConsistency({
    tableName,
    indexName: 'g-all',
    partitionKey: { name: 'g', value: { S: 'tie' } },
    expectedCount: 6,
  })
  const res = await ddb.send(new ExecuteStatementCommand({ Statement }))
  return (res.Items ?? []).map((i) => i.sk?.S)
}

/** The six rows tied on the GSI key, as a Query of the index returns them. */
async function gsiQuery(ScanIndexForward: boolean): Promise<(string | undefined)[]> {
  const res = await ddb.send(
    new QueryCommand({
      TableName: tableName,
      IndexName: 'g-all',
      KeyConditionExpression: 'g = :g AND l = :l',
      ExpressionAttributeValues: { ':g': { S: 'tie' }, ':l': { S: 't' } },
      ScanIndexForward,
    }),
  )
  return (res.Items ?? []).map((i) => i.sk?.S)
}

describe('ExecuteStatement - order of rows tied on an index key', { tags: ['partiql', 'data-plane', 'gsi', 'lsi'] }, () => {
  let supported = true
  let probe: ProbeOutcome = SUPPORTED
  let ready: Promise<void> = Promise.resolve()

  // Started here and awaited before each case, so a table that never becomes
  // ACTIVE fails every case as a failed observation instead of skipping them
  // all.
  beforeAll(() => {
    ready = (async () => {
      await ddb.send(new CreateTableCommand(tieOrderTableInput(tableName)))
      await waitUntilActive(tableName)

      // The suite's definition of "not implemented", so a target declining
      // PartiQL skips rather than failing every case here.
      probe = await probeSupport(async () => {
        await ddb.send(new ExecuteStatementCommand({
          Statement: `SELECT * FROM "${tableName}" WHERE pk = 'partiql-canary'`,
        }))
      }, { declines: declinesPartiql })
      supported = probe.kind === 'supported'
      if (!supported) return

      // An LSI is written with the table, so there is no index fill to wait
      // for here. The GSI cases wait for theirs before they read.
      for (const Item of TIE_ORDER_ITEMS) {
        await ddb.send(new PutItemCommand({ TableName: tableName, Item }))
      }
    })()
    ready.catch(() => {})
  })

  beforeEach(async (ctx) => {
    await ready
    skipIfDeclined(ctx, probe)
  })

  afterAll(async () => {
    await deleteTable(tableName)
  })

  it('returns LSI ties in the order a Query of the index does', async () => {
    expect(await sortKeys(`SELECT * FROM "${tableName}"."l-all" WHERE pk = 'tie' AND l = 't'`)).toEqual(
      ['row-b', 'row-a', 'row-c', 'row-f', 'row-d', 'row-e'],
    )
  })

  it('returns two rows sharing an LSI key in a fixed order, not sort-key order', async () => {
    expect(await sortKeys(`SELECT * FROM "${tableName}"."l-all" WHERE pk = 'k' AND l = 'b'`)).toEqual(
      ['row-3', 'row-2'],
    )
  })

  it('reverses that order under ORDER BY on the tied key descending', async () => {
    expect(
      await sortKeys(`SELECT * FROM "${tableName}"."l-all" WHERE pk = 'k' AND l = 'b' ORDER BY l DESC`),
    ).toEqual(['row-2', 'row-3'])
  })

  it('reverses all six LSI ties under ORDER BY on the tied key descending', async () => {
    const ascending = await sortKeys(`SELECT * FROM "${tableName}"."l-all" WHERE pk = 'tie' AND l = 't'`)
    expect(ascending).toHaveLength(6)
    expect(
      await sortKeys(`SELECT * FROM "${tableName}"."l-all" WHERE pk = 'tie' AND l = 't' ORDER BY l DESC`),
    ).toEqual([...ascending].reverse())
  })

  it('returns GSI ties in the order a Query of the index does', async () => {
    const read = await gsiSortKeys(`SELECT * FROM "${tableName}"."g-all" WHERE g = 'tie' AND l = 't'`)
    expect([...read].sort()).toEqual(['row-a', 'row-b', 'row-c', 'row-d', 'row-e', 'row-f'])
    expect(read).toEqual(await gsiQuery(true))
  })

  it('returns GSI ties in that order under ORDER BY on the index sort key ascending', async () => {
    const read = await gsiSortKeys(`SELECT * FROM "${tableName}"."g-all" WHERE g = 'tie' ORDER BY l ASC`)
    expect(read).toHaveLength(6)
    expect(read).toEqual(await gsiQuery(true))
  })

  it('reverses GSI ties under ORDER BY on the index sort key descending', async () => {
    const read = await gsiSortKeys(`SELECT * FROM "${tableName}"."g-all" WHERE g = 'tie' ORDER BY l DESC`)
    expect(read).toHaveLength(6)
    expect(read).toEqual(await gsiQuery(false))
    expect(read).toEqual([...(await gsiQuery(true))].reverse())
  })

  // ORDER BY that names only the partition key reads the partition backwards,
  // whichever direction it asks for. Naming the sort key as well hands the
  // direction back to the sort key. Captured on a table, an LSI and GSIs with
  // and without a sort key, in eu-west-2 and us-west-2, 2026-11-30.
  it.each([
    ['with no direction', ''],
    ['ascending', ' ASC'],
    ['descending', ' DESC'],
  ])(
    'reverses GSI ties under ORDER BY on the index partition key alone, %s',
    async (_title, direction) => {
      const read = await gsiSortKeys(`SELECT * FROM "${tableName}"."g-all" WHERE g = 'tie' ORDER BY g${direction}`)
      expect(read).toHaveLength(6)
      expect(read).toEqual(await gsiQuery(false))
    },
  )

  it('keeps GSI ties in Query order under ORDER BY on the partition key descending and the sort key', async () => {
    const read = await gsiSortKeys(`SELECT * FROM "${tableName}"."g-all" WHERE g = 'tie' ORDER BY g DESC, l`)
    expect(read).toHaveLength(6)
    expect(read).toEqual(await gsiQuery(true))
  })
})
