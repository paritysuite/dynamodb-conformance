import {
  PutItemCommand,
  GetItemCommand,
  DeleteItemCommand,
  ConditionalCheckFailedException,
} from '@aws-sdk/client-dynamodb'
import { ddb } from '../../../src/client.js'
import { declareTables, hashTableDef, cleanupItems, raceRequests } from '../../../src/helpers.js'

declareTables(hashTableDef)

// An item can be deleted once. These tests send a batch of DeleteItem requests
// for one key at the same time and assert that exactly one of them is the
// delete, whichever it turns out to be.

const WRITERS = 16

const writers = Array.from({ length: WRITERS }, (_, i) => i)

async function exists(pk: string): Promise<boolean> {
  const res = await ddb.send(
    new GetItemCommand({ TableName: hashTableDef.name, Key: { pk: { S: pk } }, ConsistentRead: true }),
  )
  return res.Item !== undefined
}

describe('DeleteItem — concurrent deletes of one item', { tags: ['delete-item', 'data-plane'] }, () => {
  const keys = ['conc-del-plain', 'conc-del-guarded', 'conc-del-stale']

  afterAll(async () => {
    await cleanupItems(hashTableDef.name, keys.map((pk) => ({ pk: { S: pk } })))
  })

  it('returns the deleted item to exactly one of the unconditional deletes that collided', async () => {
    const item = { pk: { S: 'conc-del-plain' }, payload: { S: 'only-one-delete-sees-this' } }
    await ddb.send(new PutItemCommand({ TableName: hashTableDef.name, Item: item }))

    const outcomes = await raceRequests(
      writers.map(
        () => () =>
          ddb.send(
            new DeleteItemCommand({
              TableName: hashTableDef.name,
              Key: { pk: { S: 'conc-del-plain' } },
              ReturnValues: 'ALL_OLD',
            }),
          ),
      ),
    )

    // Deleting an absent item succeeds, so every request is accepted. Only the
    // one that found the item has anything to return.
    expect(outcomes.filter((o) => !o.ok)).toEqual([])
    const returned = outcomes.flatMap((o) => (o.ok && o.value.Attributes ? [o.value.Attributes] : []))
    expect(returned).toEqual([item])
    expect(await exists('conc-del-plain')).toBe(false)
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/conc-ddb-optimistic-delete-race-losers-see-no-item
  it('lets exactly one guarded delete through and shows the losers no item', async () => {
    const item = { pk: { S: 'conc-del-guarded' }, version: { N: '3' }, payload: { S: 'kept-until-deleted' } }
    await ddb.send(new PutItemCommand({ TableName: hashTableDef.name, Item: item }))

    const outcomes = await raceRequests(
      writers.map(
        () => () =>
          ddb.send(
            new DeleteItemCommand({
              TableName: hashTableDef.name,
              Key: { pk: { S: 'conc-del-guarded' } },
              ConditionExpression: 'version = :seen',
              ExpressionAttributeValues: { ':seen': { N: '3' } },
              ReturnValues: 'ALL_OLD',
              ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
            }),
          ),
      ),
    )

    const won = outcomes.flatMap((o) => (o.ok ? [o.value] : []))
    expect(won).toHaveLength(1)
    expect(won[0].Attributes).toEqual(item)
    // A loser's condition is judged after the winner's delete, against no item
    // at all, so there is nothing for ALL_OLD to return.
    for (const o of outcomes) {
      if (o.ok) continue
      expect(o.error).toBeInstanceOf(ConditionalCheckFailedException)
      expect((o.error as ConditionalCheckFailedException).Item).toBeUndefined()
    }
    expect(await exists('conc-del-guarded')).toBe(false)
  })

  it('refuses every concurrent delete whose guard is stale, and returns the live item to each', async () => {
    const item = { pk: { S: 'conc-del-stale' }, version: { N: '3' } }
    await ddb.send(new PutItemCommand({ TableName: hashTableDef.name, Item: item }))

    const outcomes = await raceRequests(
      writers.map(
        () => () =>
          ddb.send(
            new DeleteItemCommand({
              TableName: hashTableDef.name,
              Key: { pk: { S: 'conc-del-stale' } },
              ConditionExpression: 'version = :stale',
              ExpressionAttributeValues: { ':stale': { N: '2' } },
              ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
            }),
          ),
      ),
    )

    // The contrast to the race above: the item is still there, so each refusal
    // has it to return.
    expect(outcomes.filter((o) => o.ok)).toEqual([])
    for (const o of outcomes) {
      if (o.ok) continue
      expect(o.error).toBeInstanceOf(ConditionalCheckFailedException)
      expect((o.error as ConditionalCheckFailedException).Item).toEqual(item)
    }
    expect(await exists('conc-del-stale')).toBe(true)
  })
})
