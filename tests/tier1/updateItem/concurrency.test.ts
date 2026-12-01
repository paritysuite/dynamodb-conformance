import {
  PutItemCommand,
  GetItemCommand,
  UpdateItemCommand,
  ConditionalCheckFailedException,
  type AttributeValue,
} from '@aws-sdk/client-dynamodb'
import { ddb } from '../../../src/client.js'
import { declareTables, hashTableDef, cleanupItems, raceRequests } from '../../../src/helpers.js'

declareTables(hashTableDef)

// Writes to one item are applied one at a time, however many arrive together.
// These tests send a batch of UpdateItem requests at once and assert what must
// hold under every interleaving: no update lost, no condition passed twice. None
// of them asserts an order, because DynamoDB promises none.

const WRITERS = 16

const writers = Array.from({ length: WRITERS }, (_, i) => i)

async function read(pk: string): Promise<Record<string, AttributeValue> | undefined> {
  const res = await ddb.send(
    new GetItemCommand({ TableName: hashTableDef.name, Key: { pk: { S: pk } }, ConsistentRead: true }),
  )
  return res.Item
}

describe('UpdateItem — concurrent writers on one item', { tags: ['update-item', 'data-plane'] }, () => {
  const keys = [
    'conc-upd-add',
    'conc-upd-add-new',
    'conc-upd-set',
    'conc-upd-append',
    'conc-upd-paths',
    'conc-upd-version',
    'conc-upd-loser-image',
    'conc-upd-stale',
  ]

  afterAll(async () => {
    await cleanupItems(hashTableDef.name, keys.map((pk) => ({ pk: { S: pk } })))
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/concurrent-add-returns-exact-permutation-of-counter-values
  it('applies every concurrent ADD and hands each caller a different counter value', async () => {
    await ddb.send(
      new PutItemCommand({ TableName: hashTableDef.name, Item: { pk: { S: 'conc-upd-add' }, n: { N: '0' } } }),
    )

    const outcomes = await raceRequests(
      writers.map(
        () => () =>
          ddb.send(
            new UpdateItemCommand({
              TableName: hashTableDef.name,
              Key: { pk: { S: 'conc-upd-add' } },
              UpdateExpression: 'ADD n :one',
              ExpressionAttributeValues: { ':one': { N: '1' } },
              ReturnValues: 'UPDATED_NEW',
            }),
          ),
      ),
    )

    expect(outcomes.filter((o) => !o.ok)).toEqual([])
    // Every caller saw the counter at a different step, so the values returned
    // are exactly 1..WRITERS: a lost update would repeat one and skip another.
    const returned = outcomes.flatMap((o) => (o.ok ? [Number(o.value.Attributes!.n.N)] : []))
    expect(returned.sort((a, b) => a - b)).toEqual(writers.map((i) => i + 1))
    expect((await read('conc-upd-add'))!.n.N).toBe(String(WRITERS))
  })

  it('applies every concurrent ADD when the item does not exist yet', async () => {
    const outcomes = await raceRequests(
      writers.map(
        () => () =>
          ddb.send(
            new UpdateItemCommand({
              TableName: hashTableDef.name,
              Key: { pk: { S: 'conc-upd-add-new' } },
              UpdateExpression: 'ADD n :one',
              ExpressionAttributeValues: { ':one': { N: '1' } },
            }),
          ),
      ),
    )

    expect(outcomes.filter((o) => !o.ok)).toEqual([])
    // Whichever request creates the item, the others must add to it rather than
    // create it again.
    expect(await read('conc-upd-add-new')).toEqual({ pk: { S: 'conc-upd-add-new' }, n: { N: String(WRITERS) } })
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/atomic-counter-and-set-add-survive-concurrent-updates
  it('keeps every member when concurrent ADDs grow one string set', async () => {
    await ddb.send(new PutItemCommand({ TableName: hashTableDef.name, Item: { pk: { S: 'conc-upd-set' } } }))

    const outcomes = await raceRequests(
      writers.map(
        (i) => () =>
          ddb.send(
            new UpdateItemCommand({
              TableName: hashTableDef.name,
              Key: { pk: { S: 'conc-upd-set' } },
              UpdateExpression: 'ADD members :m',
              ExpressionAttributeValues: { ':m': { SS: [`member-${i}`] } },
            }),
          ),
      ),
    )

    expect(outcomes.filter((o) => !o.ok)).toEqual([])
    const members = (await read('conc-upd-set'))!.members.SS!
    expect([...members].sort()).toEqual(writers.map((i) => `member-${i}`).sort())
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/concurrent-unconditional-list-append-loses-no-element
  it('loses no element when concurrent list_append updates grow one list', async () => {
    await ddb.send(
      new PutItemCommand({ TableName: hashTableDef.name, Item: { pk: { S: 'conc-upd-append' }, log: { L: [] } } }),
    )

    const outcomes = await raceRequests(
      writers.map(
        (i) => () =>
          ddb.send(
            new UpdateItemCommand({
              TableName: hashTableDef.name,
              Key: { pk: { S: 'conc-upd-append' } },
              UpdateExpression: 'SET #log = list_append(#log, :entry)',
              ExpressionAttributeNames: { '#log': 'log' },
              ExpressionAttributeValues: { ':entry': { L: [{ S: `entry-${i}` }] } },
              ReturnValues: 'UPDATED_NEW',
            }),
          ),
      ),
    )

    expect(outcomes.filter((o) => !o.ok)).toEqual([])
    const final = (await read('conc-upd-append'))!.log.L!.map((e) => e.S)
    expect([...final].sort()).toEqual(writers.map((i) => `entry-${i}`).sort())

    // Each caller's post-image is the list as it stood once its own append
    // landed: a prefix of the final list, ending in the caller's own entry. Two
    // callers handed the same prefix would mean one overwrote the other.
    const lengths = outcomes.map((o, i) => {
      if (!o.ok) throw o.error
      const image = o.value.Attributes!.log.L!.map((e) => e.S)
      expect(image).toEqual(final.slice(0, image.length))
      expect(image[image.length - 1]).toBe(`entry-${i}`)
      return image.length
    })
    expect(lengths.sort((a, b) => a - b)).toEqual(writers.map((i) => i + 1))
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/concurrent-disjoint-nested-map-sets-all-land
  it('lands every concurrent SET when each writes its own map key and list element', async () => {
    // One map and one list, shared by every writer. Each writer sets a key of
    // the map and an element of the list that no other writer touches, so a
    // target that rewrites the whole attribute from a stale read loses some.
    await ddb.send(
      new PutItemCommand({
        TableName: hashTableDef.name,
        Item: {
          pk: { S: 'conc-upd-paths' },
          slots: { M: {} },
          cells: { L: writers.map(() => ({ S: 'empty' })) },
        },
      }),
    )

    const outcomes = await raceRequests(
      writers.map(
        (i) => () =>
          ddb.send(
            new UpdateItemCommand({
              TableName: hashTableDef.name,
              Key: { pk: { S: 'conc-upd-paths' } },
              UpdateExpression: `SET slots.#slot = :v, cells[${i}] = :v`,
              ExpressionAttributeNames: { '#slot': `slot-${i}` },
              ExpressionAttributeValues: { ':v': { S: `writer-${i}` } },
              ReturnValues: 'UPDATED_NEW',
            }),
          ),
      ),
    )

    expect(outcomes.filter((o) => !o.ok)).toEqual([])
    const final = (await read('conc-upd-paths'))!
    expect(final.slots.M).toEqual(Object.fromEntries(writers.map((i) => [`slot-${i}`, { S: `writer-${i}` }])))
    expect(final.cells.L).toEqual(writers.map((i) => ({ S: `writer-${i}` })))

    // UPDATED_NEW holds only what the caller's own clauses wrote, whatever the
    // other writers had already put beside it.
    outcomes.forEach((o, i) => {
      if (!o.ok) throw o.error
      expect(o.value.Attributes).toEqual({
        slots: { M: { [`slot-${i}`]: { S: `writer-${i}` } } },
        cells: { L: [{ S: `writer-${i}` }] },
      })
    })
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/conc-ddb-optimistic-version-race-one-winner-per-round
  it('lets exactly one writer through a version guard in each round', async () => {
    await ddb.send(
      new PutItemCommand({
        TableName: hashTableDef.name,
        Item: { pk: { S: 'conc-upd-version' }, version: { N: '0' }, history: { L: [] } },
      }),
    )

    const ROUNDS = 5
    const winners: number[] = []
    for (let round = 0; round < ROUNDS; round++) {
      const outcomes = await raceRequests(
        writers.map(
          (i) => () =>
            ddb.send(
              new UpdateItemCommand({
                TableName: hashTableDef.name,
                Key: { pk: { S: 'conc-upd-version' } },
                UpdateExpression: 'SET version = :next, history = list_append(history, :me)',
                ConditionExpression: 'version = :seen',
                ExpressionAttributeValues: {
                  ':seen': { N: String(round) },
                  ':next': { N: String(round + 1) },
                  ':me': { L: [{ N: String(i) }] },
                },
              }),
            ),
        ),
      )

      const won = outcomes.flatMap((o, i) => (o.ok ? [i] : []))
      expect(won).toHaveLength(1)
      winners.push(won[0])
      for (const o of outcomes) {
        if (!o.ok) expect(o.error).toBeInstanceOf(ConditionalCheckFailedException)
      }
    }

    // The item records the winners and nobody else, in the order they won.
    const item = (await read('conc-upd-version'))!
    expect(item.version.N).toBe(String(ROUNDS))
    expect(item.history.L!.map((e) => Number(e.N))).toEqual(winners)
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/conc-ddb-optimistic-loser-all-old-is-winner-post-image-rejected
  it("hands each loser the winner's item under ReturnValuesOnConditionCheckFailure", async () => {
    await ddb.send(
      new PutItemCommand({
        TableName: hashTableDef.name,
        Item: { pk: { S: 'conc-upd-loser-image' }, version: { N: '0' }, owner: { S: 'nobody' } },
      }),
    )

    const outcomes = await raceRequests(
      writers.map(
        (i) => () =>
          ddb.send(
            new UpdateItemCommand({
              TableName: hashTableDef.name,
              Key: { pk: { S: 'conc-upd-loser-image' } },
              UpdateExpression: 'SET version = :next, #owner = :me',
              ConditionExpression: 'version = :seen',
              ExpressionAttributeNames: { '#owner': 'owner' },
              ExpressionAttributeValues: {
                ':seen': { N: '0' },
                ':next': { N: '1' },
                ':me': { S: `writer-${i}` },
              },
              ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
            }),
          ),
      ),
    )

    const won = outcomes.flatMap((o, i) => (o.ok ? [i] : []))
    expect(won).toHaveLength(1)
    const afterWinner = {
      pk: { S: 'conc-upd-loser-image' },
      version: { N: '1' },
      owner: { S: `writer-${won[0]}` },
    }
    // A loser's condition is judged against the item as the winner left it, and
    // that is the item it is handed: enough to retry from without a read.
    for (const o of outcomes) {
      if (o.ok) continue
      expect(o.error).toBeInstanceOf(ConditionalCheckFailedException)
      expect((o.error as ConditionalCheckFailedException).Item).toEqual(afterWinner)
    }
    expect(await read('conc-upd-loser-image')).toEqual(afterWinner)
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/stale-condition-update-rejected-leaves-counter-and-audit-trail-intact
  it('applies no part of concurrent updates whose condition is already stale', async () => {
    const seeded = {
      pk: { S: 'conc-upd-stale' },
      version: { N: '7' },
      hits: { N: '100' },
      audit: { L: [{ S: 'seed' }] },
    }
    await ddb.send(new PutItemCommand({ TableName: hashTableDef.name, Item: seeded }))

    const outcomes = await raceRequests(
      writers.map(
        (i) => () =>
          ddb.send(
            new UpdateItemCommand({
              TableName: hashTableDef.name,
              Key: { pk: { S: 'conc-upd-stale' } },
              UpdateExpression: 'SET version = :next, audit = list_append(audit, :me) ADD hits :one',
              ConditionExpression: 'version = :stale',
              ExpressionAttributeValues: {
                ':stale': { N: '6' },
                ':next': { N: '8' },
                ':me': { L: [{ S: `writer-${i}` }] },
                ':one': { N: '1' },
              },
            }),
          ),
      ),
    )

    expect(outcomes.filter((o) => o.ok)).toEqual([])
    for (const o of outcomes) {
      if (!o.ok) expect(o.error).toBeInstanceOf(ConditionalCheckFailedException)
    }
    // No clause of a refused update lands: not the SET, the append or the ADD.
    expect(await read('conc-upd-stale')).toEqual(seeded)
  })
})
