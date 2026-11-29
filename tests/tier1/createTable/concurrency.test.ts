import {
  CreateTableCommand,
  ListTablesCommand,
  ResourceInUseException,
} from '@aws-sdk/client-dynamodb'
import { ddb } from '../../../src/client.js'
import { uniqueTableName, waitUntilActive, deleteTable, raceRequests } from '../../../src/helpers.js'

describe('CreateTable — concurrent creates of one name', { tags: ['create-table', 'control-plane'] }, () => {
  const tablesToCleanup: string[] = []

  afterAll(async () => {
    await Promise.all(tablesToCleanup.map(deleteTable))
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/concurrent-create-table-single-winner
  it('creates the table once and refuses every other request as in use', async () => {
    const name = uniqueTableName('ct_race')
    tablesToCleanup.push(name)

    const outcomes = await raceRequests(
      Array.from({ length: 6 }, () => () =>
        ddb.send(
          new CreateTableCommand({
            TableName: name,
            AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
            KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
            BillingMode: 'PAY_PER_REQUEST',
          }),
        ),
      ),
    )

    expect(outcomes.filter((o) => o.ok)).toHaveLength(1)
    // The wording of the refusal depends on whether the loser arrived before
    // the winner's table was registered or after, so only the code is pinned.
    for (const o of outcomes) {
      if (!o.ok) expect(o.error).toBeInstanceOf(ResourceInUseException)
    }

    await waitUntilActive(name)
    const listed: string[] = []
    let start: string | undefined
    do {
      const page = await ddb.send(new ListTablesCommand({ ExclusiveStartTableName: start }))
      listed.push(...(page.TableNames ?? []))
      start = page.LastEvaluatedTableName
    } while (start)
    expect(listed.filter((n) => n === name)).toEqual([name])
  })
})
