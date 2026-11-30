import {
  CreateTableCommand,
  DeleteTableCommand,
  DescribeTableCommand,
  DynamoDBServiceException,
  ResourceNotFoundException,
  UpdateTableCommand,
} from '@aws-sdk/client-dynamodb'
import { ddb } from '../../../src/client.js'
import { uniqueTableName, waitUntilActive, deleteTable } from '../../../src/helpers.js'
import { indeterminateFrom } from '../../../src/indeterminate.js'

// Real DynamoDB takes a few seconds to create an on-demand table and a few
// more to delete one, and refuses changes to the table for as long as either
// lasts. A target whose tables are ACTIVE at once, or gone at once, has no such
// moment to ask about, so these tests skip there. Every attempt uses a table of
// its own, and a request that found the table already out of the state is asked
// again of a fresh one.
const ATTEMPTS = 3

/** What a request came back with: accepted, or refused with this error. */
type Answer = { ok: true } | { ok: false; error: DynamoDBServiceException }

async function answerTo(request: () => Promise<unknown>): Promise<Answer> {
  try {
    await request()
    return { ok: true }
  } catch (error) {
    if (error instanceof DynamoDBServiceException) return { ok: false, error }
    throw error
  }
}

/** The table's status, or undefined once the table is gone. */
async function statusOf(name: string): Promise<string | undefined> {
  try {
    return (await ddb.send(new DescribeTableCommand({ TableName: name }))).Table?.TableStatus
  } catch (error) {
    if (error instanceof ResourceNotFoundException) return undefined
    throw error
  }
}

/** The request was refused with this error. An answer that is no answer at all is reported as such. */
function expectRefused(answer: Answer, name: string, message: string): void {
  if (answer.ok) throw new Error(`expected ${name}, but the request was accepted`)
  if (answer.error.name !== name) {
    const noAnswer = indeterminateFrom(answer.error)
    if (noAnswer) throw noAnswer
  }
  expect(answer.error.name).toBe(name)
  expect(answer.error.message).toBe(message)
}

describe('Table states — changes to a table that is being created or deleted', { tags: ['create-table', 'delete-table', 'update-table', 'control-plane', 'negative-path'] }, () => {
  const tablesToCleanup: string[] = []

  const create = (name: string) =>
    ddb.send(
      new CreateTableCommand({
        TableName: name,
        AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
        KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
        BillingMode: 'PAY_PER_REQUEST',
      }),
    )

  afterAll(async () => {
    // A table that is being created or updated cannot be deleted yet, so each
    // one is given time to settle first. One that is already gone, or going,
    // needs nothing.
    await Promise.all(
      tablesToCleanup.map(async (name) => {
        const deadline = Date.now() + 150_000
        for (;;) {
          const status = await statusOf(name)
          if (status === undefined || status === 'DELETING') return
          if (status === 'ACTIVE' || Date.now() >= deadline) break
          await new Promise((resolve) => setTimeout(resolve, 500))
        }
        await deleteTable(name)
      }),
    )
  })

  /**
   * What a request sent straight after CreateTable came back with, and the table
   * it was sent to. Undefined when the target's table was not CREATING to begin
   * with. The refusal names the state itself; any other answer counts only if
   * the table is still CREATING once it has been given.
   */
  async function askedWhileCreating(
    base: string,
    request: (name: string) => Promise<unknown>,
  ): Promise<{ name: string; answer: Answer } | undefined> {
    let last: { name: string; answer: Answer } | undefined
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      const name = uniqueTableName(base)
      tablesToCleanup.push(name)
      const created = await create(name)
      if (created.TableDescription?.TableStatus !== 'CREATING') return undefined
      const answer = await answerTo(() => request(name))
      last = { name, answer }
      if (!answer.ok && answer.error.name === 'ResourceInUseException') return last
      if ((await statusOf(name)) === 'CREATING') return last
    }
    return last
  }

  // ported from aws-emulator-evaluation-suite: dynamodb/ddbctl-table-refuses-changes-while-creating-and-deleting
  it('refuses UpdateTable on a table that is still being created', async ({ skip }) => {
    const asked = await askedWhileCreating('ts_creating_upd', (TableName) =>
      ddb.send(
        new UpdateTableCommand({
          TableName,
          BillingMode: 'PROVISIONED',
          ProvisionedThroughput: { ReadCapacityUnits: 1, WriteCapacityUnits: 1 },
        }),
      ),
    )
    if (!asked) return skip()
    expectRefused(
      asked.answer,
      'ResourceInUseException',
      `Attempt to change a resource which is still in use: Table is being created: ${asked.name}`,
    )
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/ddbctl-table-refuses-changes-while-creating-and-deleting
  it('refuses DeleteTable on a table that is still being created', async ({ skip }) => {
    const asked = await askedWhileCreating('ts_creating_del', (TableName) =>
      ddb.send(new DeleteTableCommand({ TableName })),
    )
    if (!asked) return skip()
    expectRefused(
      asked.answer,
      'ResourceInUseException',
      `Attempt to change a resource which is still in use: Table is being created: ${asked.name}`,
    )
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/ddbctl-table-refuses-changes-while-creating-and-deleting
  it('refuses a second DeleteTable while the table is being deleted', { timeout: 120_000 }, async ({ skip }) => {
    let last: { name: string; answer: Answer } | undefined
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      const name = uniqueTableName('ts_deleting')
      tablesToCleanup.push(name)
      await create(name)
      await waitUntilActive(name)
      await ddb.send(new DeleteTableCommand({ TableName: name }))
      // Gone already: this target has no DELETING state to ask about.
      if ((await statusOf(name)) === undefined && !last) return skip()
      const answer = await answerTo(() => ddb.send(new DeleteTableCommand({ TableName: name })))
      last = { name, answer }
      // Not found means the table went between the two requests, which says
      // nothing about a table that is still DELETING.
      if (answer.ok || answer.error.name !== 'ResourceNotFoundException') break
    }
    expectRefused(
      last!.answer,
      'ResourceInUseException',
      `Attempt to change a resource which is still in use: Table is being deleted: ${last!.name}`,
    )
  })
})
