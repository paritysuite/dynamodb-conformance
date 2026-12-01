import {
  CreateTableCommand,
  DeleteTableCommand,
  DescribeTableCommand,
  DynamoDBServiceException,
  GetItemCommand,
  PutItemCommand,
  QueryCommand,
  ResourceNotFoundException,
  UpdateTableCommand,
  type CreateTableCommandInput,
} from '@aws-sdk/client-dynamodb'
import { DescribeStreamCommand, ListStreamsCommand } from '@aws-sdk/client-dynamodb-streams'
import { ddb, ddbStreams } from '../../../src/client.js'
import { uniqueTableName, waitUntilActive, deleteTable } from '../../../src/helpers.js'
import { indeterminateFrom } from '../../../src/indeterminate.js'
import { skipUnlessSupported } from '../../../src/infra.js'

// Real DynamoDB takes a few seconds to create an on-demand table and a few
// more to delete one, and refuses changes to the table for as long as either
// lasts. A target whose tables are ACTIVE at once, or gone at once, has no such
// moment to ask about, so these tests skip there. Every attempt uses a table of
// its own, and a request that found the table already out of the state is asked
// again of a fresh one.
const ATTEMPTS = 3

/** What a request came back with: accepted with this value, or refused with this error. */
type Answer<T = unknown> = { ok: true; value: T } | { ok: false; error: DynamoDBServiceException }

async function answerTo<T>(request: () => Promise<T>): Promise<Answer<T>> {
  try {
    return { ok: true, value: await request() }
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

const tablesToCleanup: string[] = []

/**
 * Delete every table the tests in this file created. A table that is being
 * created or updated cannot be deleted yet, so each one is given time to settle
 * first. One that is already gone, or going, needs nothing.
 */
async function cleanupTables(): Promise<void> {
  const names = tablesToCleanup.splice(0)
  await Promise.all(
    names.map(async (name) => {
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
}

const create = (name: string, extra: Partial<CreateTableCommandInput> = {}) =>
  ddb.send(
    new CreateTableCommand({
      TableName: name,
      AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
      KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
      BillingMode: 'PAY_PER_REQUEST',
      ...extra,
    }),
  )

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

/**
 * Like askedWhileCreating, for an answer that does not name the state: only an
 * answer the table was still CREATING after counts. Undefined when the target's
 * table was not CREATING to begin with, or had always left the state by the
 * time the answer came back.
 */
async function answeredWhileCreating<T>(
  base: string,
  request: (name: string) => Promise<T>,
  extra: Partial<CreateTableCommandInput> = {},
): Promise<{ name: string; answer: Answer<T> } | undefined> {
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const name = uniqueTableName(base)
    tablesToCleanup.push(name)
    const created = await create(name, extra)
    if (created.TableDescription?.TableStatus !== 'CREATING') return undefined
    const answer = await answerTo(() => request(name))
    if ((await statusOf(name)) === 'CREATING') return { name, answer }
  }
  return undefined
}

describe('Table states — changes to a table that is being created or deleted', { tags: ['create-table', 'delete-table', 'update-table', 'control-plane', 'negative-path'] }, () => {
  afterAll(cleanupTables)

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

  // The table still exists while it is DELETING, so its name is taken: the
  // refusal is the one a CreateTable gets for any table that exists, and does
  // not mention the deletion.
  it('refuses CreateTable of a name whose table is still being deleted', { timeout: 120_000 }, async ({ skip }) => {
    let last: { name: string; answer: Answer } | undefined
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      const name = uniqueTableName('ts_recreate')
      tablesToCleanup.push(name)
      await create(name)
      await waitUntilActive(name)
      await ddb.send(new DeleteTableCommand({ TableName: name }))
      // Gone already: this target has no DELETING state to ask about.
      if ((await statusOf(name)) !== 'DELETING' && !last) return skip()
      const answer = await answerTo(() => create(name))
      last = { name, answer }
      // A create that was accepted may have found the name already free, so it
      // is asked again of a fresh table. The table it made is cleaned up.
      if (!answer.ok) break
    }
    expectRefused(last!.answer, 'ResourceInUseException', `Table already exists: ${last!.name}`)
  })
})

describe('Table states — deleting a table whose throughput is being updated', { tags: ['update-table', 'delete-table', 'control-plane', 'negative-path'] }, () => {
  afterAll(cleanupTables)

  // A throughput change leaves the table UPDATING for a few seconds, and the
  // table cannot be deleted until it is ACTIVE again. The refusal names the
  // update, so an answer given after the update had finished cannot pass for
  // it; a delete that was accepted is asked again of a fresh table.
  it('refuses DeleteTable while a throughput change is still being applied', { timeout: 150_000 }, async ({ skip }) => {
    let last: { name: string; answer: Answer } | undefined
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      const name = uniqueTableName('ts_updating')
      tablesToCleanup.push(name)
      await create(name, {
        BillingMode: 'PROVISIONED',
        ProvisionedThroughput: { ReadCapacityUnits: 1, WriteCapacityUnits: 1 },
      })
      await waitUntilActive(name)
      const updated = await ddb.send(
        new UpdateTableCommand({
          TableName: name,
          ProvisionedThroughput: { ReadCapacityUnits: 2, WriteCapacityUnits: 2 },
        }),
      )
      // Applied at once: this target has no UPDATING state to ask about.
      if (updated.TableDescription?.TableStatus !== 'UPDATING') return skip()
      const answer = await answerTo(() => ddb.send(new DeleteTableCommand({ TableName: name })))
      last = { name, answer }
      if (!answer.ok) break
    }
    expectRefused(
      last!.answer,
      'ResourceInUseException',
      `Attempt to change a resource which is still in use: Table: ${last!.name} is in the process of being updated.`,
    )
  })
})

describe('Table states — item requests to a table that is being created', { tags: ['put-item', 'get-item', 'query', 'data-plane', 'negative-path'] }, () => {
  afterAll(cleanupTables)

  // Until the table is ACTIVE, the data plane answers as if it did not exist:
  // the refusal is the bare not-found message, with no table name and nothing
  // about the state, so only an answer the table was still CREATING after
  // counts.
  it('refuses PutItem on a table that is still being created as not found', async ({ skip }) => {
    const asked = await answeredWhileCreating('ts_creating_put', (TableName) =>
      ddb.send(new PutItemCommand({ TableName, Item: { pk: { S: 'a' } } })),
    )
    if (!asked) return skip()
    expectRefused(asked.answer, 'ResourceNotFoundException', 'Requested resource not found')
  })

  it('refuses GetItem on a table that is still being created as not found', async ({ skip }) => {
    const asked = await answeredWhileCreating('ts_creating_get', (TableName) =>
      ddb.send(new GetItemCommand({ TableName, Key: { pk: { S: 'a' } } })),
    )
    if (!asked) return skip()
    expectRefused(asked.answer, 'ResourceNotFoundException', 'Requested resource not found')
  })

  it('refuses Query on a table that is still being created as not found', async ({ skip }) => {
    const asked = await answeredWhileCreating('ts_creating_query', (TableName) =>
      ddb.send(
        new QueryCommand({
          TableName,
          KeyConditionExpression: 'pk = :pk',
          ExpressionAttributeValues: { ':pk': { S: 'a' } },
        }),
      ),
    )
    if (!asked) return skip()
    expectRefused(asked.answer, 'ResourceNotFoundException', 'Requested resource not found')
  })
})

describe('Table states — item writes to a table that is being deleted', { tags: ['put-item', 'describe-table', 'delete-table', 'data-plane'] }, () => {
  afterAll(cleanupTables)

  // After DeleteTable, DynamoDB may accept writes for a moment, then refuses
  // them as not found, and DescribeTable reports DELETING until it too answers
  // not found. How long each phase lasts varies from one delete to the next,
  // so the test asks only that the answers move one way: from accepted to
  // refused for PutItem, from DELETING to not found for DescribeTable, with no
  // write accepted once the table can no longer be described.
  // ported from aws-emulator-evaluation-suite: dynamodb/describe-table-after-delete-table-reads-deleting-until-not-found
  // ported from aws-emulator-evaluation-suite: dynamodb/put-item-on-deleting-table-rejected
  it('answers DescribeTable and PutItem after DeleteTable one way only, from DELETING and accepted to not found', { timeout: 150_000 }, async ({ skip }) => {
    const name = uniqueTableName('ts_gone')
    tablesToCleanup.push(name)
    await create(name)
    await waitUntilActive(name)
    const deleted = await ddb.send(new DeleteTableCommand({ TableName: name }))

    // One entry per poll. A request that got no answer at all (a throttle or a
    // server error the SDK's retries did not outlast) is kept as undefined: it
    // says nothing about the table, so it is left out of the checks rather
    // than ending the observation.
    const describes: (string | undefined)[] = []
    const puts: (string | undefined)[] = []
    let noAnswer: Error | undefined
    const answerOf = (answer: Answer, accepted: (value: unknown) => string): string | undefined => {
      if (answer.ok) return accepted(answer.value)
      const indeterminate = indeterminateFrom(answer.error)
      if (indeterminate) {
        noAnswer = indeterminate
        return undefined
      }
      return `${answer.error.name}: ${answer.error.message}`
    }
    const notFound = `ResourceNotFoundException: Requested resource not found: Table: ${name} not found`
    const refused = 'ResourceNotFoundException: Requested resource not found'

    // Alternate the two until DescribeTable has answered not found, then a few
    // pairs more to see that it stays that way.
    const deadline = Date.now() + 120_000
    let afterGone = 0
    for (let k = 0; afterGone < 5 && Date.now() < deadline; k++) {
      const described = await answerTo(() => ddb.send(new DescribeTableCommand({ TableName: name })))
      describes.push(answerOf(described, (value) => (value as { Table?: { TableStatus?: string } }).Table?.TableStatus ?? 'no status'))
      // Gone already: this target has no DELETING state to ask about.
      if (k === 0 && !described.ok && describes[0] === notFound) return skip()
      const put = await answerTo(() => ddb.send(new PutItemCommand({ TableName: name, Item: { pk: { S: `k${k}` } } })))
      puts.push(answerOf(put, () => 'accepted'))
      if (describes[k] === notFound) afterGone++
      await new Promise((resolve) => setTimeout(resolve, 200))
    }

    const answered = (answers: (string | undefined)[]) => answers.filter((a): a is string => a !== undefined)
    // Every DescribeTable or every PutItem went unanswered: nothing was observed.
    if (noAnswer && (answered(describes).length === 0 || answered(puts).length === 0)) throw noAnswer

    expect(deleted.TableDescription?.TableStatus).toBe('DELETING')
    // Each list's answers collapsed to their runs of equal answers.
    const runs = (answers: (string | undefined)[]) => answered(answers).filter((a, i, all) => i === 0 || a !== all[i - 1])
    expect(runs(describes)).toEqual(['DELETING', notFound])
    const firstPut = answered(puts)[0]
    expect(runs(puts)).toEqual(firstPut === 'accepted' ? ['accepted', refused] : [refused])
    // No write accepted from the first not-found DescribeTable on.
    expect(answered(puts.slice(describes.indexOf(notFound))).every((a) => a === refused)).toBe(true)
  })
})

describe('Table states — the stream of a table that is being created', { tags: ['streams', 'create-table', 'control-plane'] }, () => {
  skipUnlessSupported(() => ddbStreams.send(new ListStreamsCommand({ Limit: 1 })))
  afterAll(cleanupTables)

  // CreateTable with a stream names the stream at once, and DescribeStream
  // answers for it while the table is CREATING: the stream is ENABLING and has
  // no shards until the table is ACTIVE.
  it('describes the stream of a table that is still being created as ENABLING with no shards', async ({ skip }) => {
    const asked = await answeredWhileCreating(
      'ts_creating_stream',
      async (TableName) => {
        const arn = (await ddb.send(new DescribeTableCommand({ TableName }))).Table?.LatestStreamArn
        if (!arn) return { arn, stream: undefined }
        return { arn, stream: (await ddbStreams.send(new DescribeStreamCommand({ StreamArn: arn }))).StreamDescription }
      },
      { StreamSpecification: { StreamEnabled: true, StreamViewType: 'KEYS_ONLY' } },
    )
    if (!asked) return skip()
    if (!asked.answer.ok) throw asked.answer.error
    expect(asked.answer.value.arn).toBeDefined()
    expect(asked.answer.value.stream?.StreamStatus).toBe('ENABLING')
    expect(asked.answer.value.stream?.Shards).toEqual([])
  })
})
