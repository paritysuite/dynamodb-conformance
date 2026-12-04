import {
  PutItemCommand,
  GetItemCommand,
  ConditionalCheckFailedException,
  type AttributeValue,
} from '@aws-sdk/client-dynamodb'
import { ddb } from '../../../src/client.js'
import { declareTables, hashTableDef, cleanupItems, raceRequests } from '../../../src/helpers.js'

declareTables(hashTableDef)

// Puts to one key are applied one at a time, however many arrive together.
// These tests send a batch at once and assert what must hold whichever order
// they land in.

const WRITERS = 16

const writers = Array.from({ length: WRITERS }, (_, i) => i)

/** A whole item only writer `i` would write: its own id, and an attribute no other writer has. */
function itemOf(pk: string, i: number): Record<string, AttributeValue> {
  return { pk: { S: pk }, writer: { N: String(i) }, [`only-${i}`]: { S: `from-${i}` } }
}

async function read(pk: string): Promise<Record<string, AttributeValue> | undefined> {
  const res = await ddb.send(
    new GetItemCommand({ TableName: hashTableDef.name, Key: { pk: { S: pk } }, ConsistentRead: true }),
  )
  return res.Item
}

describe('PutItem — concurrent writers on one key', { tags: ['put-item', 'data-plane'] }, () => {
  const keys = ['conc-put-create', 'conc-put-create-image', 'conc-put-last', 'conc-put-chain', 'conc-put-version']

  afterAll(async () => {
    await cleanupItems(hashTableDef.name, keys.map((pk) => ({ pk: { S: pk } })))
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/concurrent-conditional-put-distinct-writers-winner-matches-read
  it('lets exactly one conditional put create the item', async () => {
    const outcomes = await raceRequests(
      writers.map(
        (i) => () =>
          ddb.send(
            new PutItemCommand({
              TableName: hashTableDef.name,
              Item: itemOf('conc-put-create', i),
              ConditionExpression: 'attribute_not_exists(pk)',
            }),
          ),
      ),
    )

    const won = outcomes.flatMap((o, i) => (o.ok ? [i] : []))
    expect(won).toHaveLength(1)
    for (const o of outcomes) {
      if (!o.ok) expect(o.error).toBeInstanceOf(ConditionalCheckFailedException)
    }
    // The writer told it succeeded is the writer whose item is stored.
    expect(await read('conc-put-create')).toEqual(itemOf('conc-put-create', won[0]))
  })

  it('hands each refused conditional put the item that beat it', async () => {
    const outcomes = await raceRequests(
      writers.map(
        (i) => () =>
          ddb.send(
            new PutItemCommand({
              TableName: hashTableDef.name,
              Item: itemOf('conc-put-create-image', i),
              ConditionExpression: 'attribute_not_exists(pk)',
              ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
            }),
          ),
      ),
    )

    const won = outcomes.flatMap((o, i) => (o.ok ? [i] : []))
    expect(won).toHaveLength(1)
    // A refusal carries the item its condition was judged against, which is
    // the winner's whole item and never a loser's own.
    const created = itemOf('conc-put-create-image', won[0])
    const refused = outcomes.flatMap((o) => (o.ok ? [] : [o.error]))
    expect(refused).toHaveLength(WRITERS - 1)
    for (const error of refused) {
      expect(error).toBeInstanceOf(ConditionalCheckFailedException)
      expect((error as ConditionalCheckFailedException).Item).toEqual(created)
    }
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/concurrent-put-item-last-writer-wins-without-condition
  it("stores one writer's whole item when unconditional puts collide", async () => {
    const outcomes = await raceRequests(
      writers.map(
        (i) => () => ddb.send(new PutItemCommand({ TableName: hashTableDef.name, Item: itemOf('conc-put-last', i) })),
      ),
    )
    expect(outcomes.filter((o) => !o.ok)).toEqual([])

    // A put replaces the item, so what is stored is exactly one writer's item
    // with nothing left over from any other.
    const stored = (await read('conc-put-last'))!
    expect(stored).toEqual(itemOf('conc-put-last', Number(stored.writer.N)))
    // And it stays that writer's: a consistent read does not move between them.
    for (let i = 0; i < 3; i++) {
      expect(await read('conc-put-last')).toEqual(stored)
    }
  })

  it('returns each replaced item to exactly one of the puts that collided', async () => {
    const outcomes = await raceRequests(
      writers.map(
        (i) => () =>
          ddb.send(
            new PutItemCommand({
              TableName: hashTableDef.name,
              Item: itemOf('conc-put-chain', i),
              ReturnValues: 'ALL_OLD',
            }),
          ),
      ),
    )
    expect(outcomes.filter((o) => !o.ok)).toEqual([])

    // Applied one at a time, the puts form a chain: the first replaces nothing,
    // and every later one replaces the item the put before it wrote. So one
    // response carries no Attributes, each of the others carries a different
    // writer's whole item, and the writer nobody replaced is the one stored.
    const replaced = outcomes.flatMap((o) => (o.ok && o.value.Attributes ? [o.value.Attributes] : []))
    expect(replaced).toHaveLength(WRITERS - 1)
    for (const old of replaced) {
      expect(old).toEqual(itemOf('conc-put-chain', Number(old.writer.N)))
    }
    const replacedWriters = replaced.map((old) => Number(old.writer.N))
    expect(new Set(replacedWriters).size).toBe(WRITERS - 1)

    const stored = (await read('conc-put-chain'))!
    expect(replacedWriters).not.toContain(Number(stored.writer.N))
    expect(stored).toEqual(itemOf('conc-put-chain', Number(stored.writer.N)))
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/conc-ddb-optimistic-put-race-winner-payload-intact
  it('keeps only the winner of each round when version-guarded puts replace the item', async () => {
    await ddb.send(
      new PutItemCommand({
        TableName: hashTableDef.name,
        Item: { pk: { S: 'conc-put-version' }, version: { N: '0' } },
      }),
    )

    const ROUNDS = 4
    for (let round = 0; round < ROUNDS; round++) {
      const outcomes = await raceRequests(
        writers.map(
          (i) => () =>
            ddb.send(
              new PutItemCommand({
                TableName: hashTableDef.name,
                Item: { ...itemOf('conc-put-version', i), version: { N: String(round + 1) } },
                ConditionExpression: 'version = :seen',
                ExpressionAttributeValues: { ':seen': { N: String(round) } },
              }),
            ),
        ),
      )

      const won = outcomes.flatMap((o, i) => (o.ok ? [i] : []))
      expect(won).toHaveLength(1)
      for (const o of outcomes) {
        if (!o.ok) expect(o.error).toBeInstanceOf(ConditionalCheckFailedException)
      }
      // Nothing of a loser's item, or of the previous round's winner, survives.
      expect(await read('conc-put-version')).toEqual({
        ...itemOf('conc-put-version', won[0]),
        version: { N: String(round + 1) },
      })
    }
  })
})
