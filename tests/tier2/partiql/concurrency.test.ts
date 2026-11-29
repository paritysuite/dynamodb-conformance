import {
  ExecuteStatementCommand,
  GetItemCommand,
  PutItemCommand,
  ConditionalCheckFailedException,
} from '@aws-sdk/client-dynamodb'
import { ddb } from '../../../src/client.js'
import { isUnsupportedFault } from '../../../src/infra.js'
import { declareTables, hashTableDef, cleanupItems, raceRequests } from '../../../src/helpers.js'

declareTables(hashTableDef)

// A PartiQL UPDATE or DELETE whose WHERE clause names more than the key is a
// conditional write: the extra predicates are the condition. Racing them on one
// item has to end with the write applied once, however many statements arrive
// together.

const WRITERS = 16

describe('PartiQL - concurrent conditional writes to one item', { tags: ['partiql', 'data-plane'] }, () => {
  let supported = true
  const T = hashTableDef.name
  const keys = ['pq-conc-update', 'pq-conc-delete']

  beforeAll(async () => {
    try {
      await ddb.send(new ExecuteStatementCommand({
        Statement: `SELECT * FROM "${T}" WHERE pk = 'partiql-concurrency-canary'`,
      }))
    } catch (e: unknown) {
      // The same canary the other PartiQL files run: a target signalling the
      // operation is unimplemented skips rather than failing every case.
      if (isUnsupportedFault(e) || (e instanceof Error && e.name === 'UnrecognizedClientException')) {
        supported = false
      }
    }
  })

  beforeEach(({ skip }) => { if (!supported) skip() })

  afterAll(async () => {
    await cleanupItems(T, keys.map((pk) => ({ pk: { S: pk } })))
  })

  async function read(pk: string) {
    const res = await ddb.send(new GetItemCommand({ TableName: T, Key: { pk: { S: pk } }, ConsistentRead: true }))
    return res.Item
  }

  // ported from aws-emulator-evaluation-suite: dynamodb/execute-statement-conditional-update-failure
  it('lets exactly one of the UPDATEs guarded on the same value through', async () => {
    await ddb.send(new PutItemCommand({ TableName: T, Item: { pk: { S: 'pq-conc-update' }, claimed: { N: '0' } } }))

    const outcomes = await raceRequests(
      Array.from({ length: WRITERS }, (_, i) => () =>
        ddb.send(new ExecuteStatementCommand({
          Statement: `UPDATE "${T}" SET claimed = 1 SET claimant = ? WHERE pk = ? AND claimed = 0`,
          Parameters: [{ N: String(i) }, { S: 'pq-conc-update' }],
        })),
      ),
    )

    const won = outcomes.flatMap((o, i) => (o.ok ? [i] : []))
    expect(won).toHaveLength(1)
    for (const o of outcomes) {
      if (!o.ok) expect(o.error).toBeInstanceOf(ConditionalCheckFailedException)
    }
    expect(await read('pq-conc-update')).toEqual({
      pk: { S: 'pq-conc-update' },
      claimed: { N: '1' },
      claimant: { N: String(won[0]) },
    })
  })

  it('returns the item to exactly one of the DELETEs guarded on the same value', async () => {
    const item = { pk: { S: 'pq-conc-delete' }, state: { S: 'open' } }
    await ddb.send(new PutItemCommand({ TableName: T, Item: item }))

    const outcomes = await raceRequests(
      Array.from({ length: WRITERS }, () => () =>
        ddb.send(new ExecuteStatementCommand({
          Statement: `DELETE FROM "${T}" WHERE pk = ? AND state = ? RETURNING ALL OLD *`,
          Parameters: [{ S: 'pq-conc-delete' }, { S: 'open' }],
        })),
      ),
    )

    // Unlike a conditional DeleteItem, a guarded DELETE that finds no item is
    // not refused: it deletes nothing and returns nothing. So every statement
    // succeeds, and only the one that found the item has it to return.
    expect(outcomes.filter((o) => !o.ok)).toEqual([])
    const returned = outcomes.flatMap((o) => (o.ok ? o.value.Items ?? [] : []))
    expect(returned).toEqual([item])
    expect(await read('pq-conc-delete')).toBeUndefined()
  })
})
