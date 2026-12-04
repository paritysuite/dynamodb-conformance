import { ListTablesCommand } from '@aws-sdk/client-dynamodb'
import { ddb } from '../../../src/client.js'
import { compositeTableDef, declareTables, hashTableDef } from '../../../src/helpers.js'

// Two tables, because the Limit and pagination cases below need a second page
// to exist. Provisioning follows what a file declares, so this file has to ask
// for both rather than lean on whatever other files happened to create.
declareTables(hashTableDef, compositeTableDef)

describe('ListTables — basic', { tags: ['list-tables', 'control-plane'] }, () => {
  it('returns an array of table names', async () => {
    const result = await ddb.send(new ListTablesCommand({}))

    expect(Array.isArray(result.TableNames)).toBe(true)
    expect(result.TableNames!.length).toBeGreaterThan(0)
  })

  it('includes the shared test tables', async () => {
    const result = await ddb.send(new ListTablesCommand({}))
    expect(result.TableNames).toContain(hashTableDef.name)
  })

  it('respects the Limit parameter', async () => {
    const result = await ddb.send(new ListTablesCommand({ Limit: 1 }))

    expect(result.TableNames).toHaveLength(1)
    // When there are more tables, LastEvaluatedTableName should be set
    expect(result.LastEvaluatedTableName).toBeDefined()
  })

  it('paginates with ExclusiveStartTableName', async () => {
    const first = await ddb.send(new ListTablesCommand({ Limit: 1 }))
    const second = await ddb.send(
      new ListTablesCommand({
        Limit: 1,
        ExclusiveStartTableName: first.LastEvaluatedTableName,
      }),
    )

    expect(second.TableNames).toHaveLength(1)
    expect(second.TableNames![0]).not.toBe(first.TableNames![0])
  })

  it('returns table names in alphabetical order', async () => {
    const result = await ddb.send(new ListTablesCommand({}))
    const names = result.TableNames!
    const sorted = [...names].sort()
    expect(names).toEqual(sorted)
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/list-tables-limit-two-walk-matches-the-default-page-walk
  it('lists the same names on a Limit 2 walk as at the default page size', async () => {
    /** Every page of a listing, following LastEvaluatedTableName until there is none. */
    async function listPages(limit?: number): Promise<string[][]> {
      const pages: string[][] = []
      let start: string | undefined
      do {
        const page = await ddb.send(
          new ListTablesCommand({ Limit: limit, ExclusiveStartTableName: start }),
        )
        pages.push(page.TableNames ?? [])
        start = page.LastEvaluatedTableName
      } while (start && pages.length < 1000)
      return pages
    }

    const unpaged = (await listPages()).flat()
    const pages = await listPages(2)
    const paged = pages.flat()

    // Every page before the last is full, and no name is listed twice.
    expect(pages.slice(0, -1).map((page) => page.length)).toEqual(pages.slice(0, -1).map(() => 2))
    expect(pages[pages.length - 1].length).toBeLessThanOrEqual(2)
    expect(new Set(paged).size).toBe(paged.length)

    // Compared over the two tables this file declares. An account can hold
    // tables that other work creates and deletes between the two walks.
    const declared = [hashTableDef.name, compositeTableDef.name]
    const own = unpaged.filter((name) => declared.includes(name))
    expect(own).toEqual([...declared].sort())
    expect(paged.filter((name) => declared.includes(name))).toEqual(own)
  })
})
