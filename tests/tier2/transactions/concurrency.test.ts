import { randomUUID } from 'node:crypto'
import {
  PutItemCommand,
  GetItemCommand,
  BatchGetItemCommand,
  UpdateItemCommand,
  TransactWriteItemsCommand,
  TransactGetItemsCommand,
  TransactionCanceledException,
  type AttributeValue,
} from '@aws-sdk/client-dynamodb'
import { ddb } from '../../../src/client.js'
import { skipUnlessSupported } from '../../../src/infra.js'
import { declareTables, hashTableDef, cleanupItems, raceRequests, type RaceOutcome } from '../../../src/helpers.js'

declareTables(hashTableDef)

// A transaction either applies in full or not at all, and that has to hold
// while other requests are touching the same items. These tests race
// transactions against each other and against plain writes and reads, and
// assert what must be true under every interleaving.
//
// A transaction that loses a race is cancelled for one of two reasons, and
// which one depends on timing: its condition was judged after the winner
// committed (ConditionalCheckFailed), or it overlapped a transaction still in
// flight (TransactionConflict). Both are the same answer for these purposes,
// so the tests accept either and never count how many of each there were.

const WRITERS = 16

const writers = Array.from({ length: WRITERS }, (_, i) => i)

async function read(pk: string): Promise<Record<string, AttributeValue> | undefined> {
  const res = await ddb.send(
    new GetItemCommand({ TableName: hashTableDef.name, Key: { pk: { S: pk } }, ConsistentRead: true }),
  )
  return res.Item
}

/** The cancellation codes of a refused transaction, one per action, or a failure if it was refused any other way. */
function cancellationCodes(outcome: RaceOutcome<unknown>): string[] {
  if (outcome.ok) throw new Error('expected a refused transaction')
  expect(outcome.error).toBeInstanceOf(TransactionCanceledException)
  return ((outcome.error as TransactionCanceledException).CancellationReasons ?? []).map((r) => r.Code ?? '')
}

describe('Transactions - racing other requests on the same items', { tags: ['transactions', 'data-plane'] }, () => {
  // An empty TransactItems is rejected by any target that implements the
  // operation, so this separates "not implemented" from "implemented".
  skipUnlessSupported(() => ddb.send(new TransactWriteItemsCommand({ TransactItems: [] })))

  const ROUNDS = 3
  const privateKey = (round: number, i: number) => `conc-tx-private-${round}-${i}`
  const keys = [
    'conc-tx-version',
    'conc-tx-mixed',
    'conc-tx-token',
    'conc-tx-account-a',
    'conc-tx-account-b',
    ...Array.from({ length: ROUNDS }, (_, round) => writers.map((i) => privateKey(round, i))).flat(),
  ]

  afterAll(async () => {
    await cleanupItems(hashTableDef.name, keys.map((pk) => ({ pk: { S: pk } })))
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/conc-ddb-optimistic-transact-race-cancelled-leaves-no-partial-write
  it('commits at most one of the transactions racing through a version guard, and writes nothing for the rest', async () => {
    await ddb.send(
      new PutItemCommand({ TableName: hashTableDef.name, Item: { pk: { S: 'conc-tx-version' }, version: { N: '0' } } }),
    )

    let version = 0
    for (let round = 0; round < ROUNDS; round++) {
      const outcomes = await raceRequests(
        writers.map(
          (i) => () =>
            ddb.send(
              new TransactWriteItemsCommand({
                TransactItems: [
                  {
                    Update: {
                      TableName: hashTableDef.name,
                      Key: { pk: { S: 'conc-tx-version' } },
                      UpdateExpression: 'SET version = :next',
                      ConditionExpression: 'version = :seen',
                      ExpressionAttributeValues: {
                        ':seen': { N: String(version) },
                        ':next': { N: String(version + 1) },
                      },
                    },
                  },
                  // An item only this transaction writes: it exists afterwards
                  // if and only if the transaction committed.
                  { Put: { TableName: hashTableDef.name, Item: { pk: { S: privateKey(round, i) } } } },
                ],
              }),
            ),
        ),
      )

      const committed = outcomes.flatMap((o, i) => (o.ok ? [i] : []))
      expect(committed.length).toBeLessThanOrEqual(1)
      for (const o of outcomes) {
        if (o.ok) continue
        // The contended action carries the reason; the private put has none.
        const [guard, own] = cancellationCodes(o)
        expect(['ConditionalCheckFailed', 'TransactionConflict']).toContain(guard)
        expect(own).toBe('None')
      }

      const stored = await ddb.send(
        new BatchGetItemCommand({
          RequestItems: {
            [hashTableDef.name]: {
              Keys: writers.map((i) => ({ pk: { S: privateKey(round, i) } })),
              ConsistentRead: true,
            },
          },
        }),
      )
      const written = (stored.Responses![hashTableDef.name] ?? []).map((item) => item.pk.S).sort()
      expect(written).toEqual(committed.map((i) => privateKey(round, i)))

      version += committed.length
      expect((await read('conc-tx-version'))!.version.N).toBe(String(version))
    }
    // Every round could in principle cancel all sixteen, and then nothing above
    // would have shown a commit. One winner across the rounds rules that out.
    expect(version).toBeGreaterThanOrEqual(1)
  })

  it('counts every accepted increment once when transactions race plain updates on one counter', async () => {
    await ddb.send(
      new PutItemCommand({ TableName: hashTableDef.name, Item: { pk: { S: 'conc-tx-mixed' }, n: { N: '0' } } }),
    )

    const increment = {
      TableName: hashTableDef.name,
      Key: { pk: { S: 'conc-tx-mixed' } },
      UpdateExpression: 'ADD n :one',
      ExpressionAttributeValues: { ':one': { N: '1' } },
    }
    const outcomes = await raceRequests<unknown>(
      writers.map((i) =>
        i % 2 === 0
          ? () => ddb.send(new TransactWriteItemsCommand({ TransactItems: [{ Update: increment }] }))
          : () => ddb.send(new UpdateItemCommand(increment)),
      ),
    )

    outcomes.forEach((o, i) => {
      if (o.ok) return
      if (i % 2 === 0) {
        expect(cancellationCodes(o)).toEqual(['TransactionConflict'])
      } else {
        // A plain write that meets a transaction in flight is refused by name.
        expect(o.error.name).toBe('TransactionConflictException')
      }
    })
    // Whatever was refused, the counter is the number of requests accepted: an
    // accepted increment is never lost and a refused one never lands.
    const accepted = outcomes.filter((o) => o.ok).length
    expect(accepted).toBeGreaterThanOrEqual(1)
    expect((await read('conc-tx-mixed'))!.n.N).toBe(String(accepted))
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/transact-write-token-dedupes-under-concurrent-submission
  it('applies a transaction once when one ClientRequestToken is submitted several times at once', async () => {
    const token = randomUUID()
    const outcomes = await raceRequests(
      Array.from({ length: 8 }, () => () =>
        ddb.send(
          new TransactWriteItemsCommand({
            ClientRequestToken: token,
            TransactItems: [
              {
                Update: {
                  TableName: hashTableDef.name,
                  Key: { pk: { S: 'conc-tx-token' } },
                  UpdateExpression: 'ADD n :one',
                  ExpressionAttributeValues: { ':one': { N: '1' } },
                },
              },
            ],
          }),
        ),
      ),
    )

    // A duplicate that arrives while the first is in flight is told so; one
    // that arrives after is answered as a success without being applied again.
    expect(outcomes.filter((o) => o.ok).length).toBeGreaterThanOrEqual(1)
    for (const o of outcomes) {
      if (!o.ok) expect(o.error.name).toBe('TransactionInProgressException')
    }
    expect(await read('conc-tx-token')).toEqual({ pk: { S: 'conc-tx-token' }, n: { N: '1' } })
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/transact-get-items-never-observes-a-torn-transfer
  it('never shows TransactGetItems half of a transfer between two items', async () => {
    const a = 'conc-tx-account-a'
    const b = 'conc-tx-account-b'
    for (const pk of [a, b]) {
      await ddb.send(
        new PutItemCommand({ TableName: hashTableDef.name, Item: { pk: { S: pk }, balance: { N: '100' } } }),
      )
    }

    const TRANSFERS = 12
    let transferring = true
    // Moves 10 one way, then 10 back, so the two balances always sum to 200.
    const transfers = (async () => {
      const done: RaceOutcome<unknown>[] = []
      try {
        for (let i = 0; i < TRANSFERS; i++) {
          const [from, to] = i % 2 === 0 ? [a, b] : [b, a]
          const [outcome] = await raceRequests([
            () =>
              ddb.send(
                new TransactWriteItemsCommand({
                  TransactItems: [
                    {
                      Update: {
                        TableName: hashTableDef.name,
                        Key: { pk: { S: from } },
                        UpdateExpression: 'ADD balance :debit',
                        ExpressionAttributeValues: { ':debit': { N: '-10' } },
                      },
                    },
                    {
                      Update: {
                        TableName: hashTableDef.name,
                        Key: { pk: { S: to } },
                        UpdateExpression: 'ADD balance :credit',
                        ExpressionAttributeValues: { ':credit': { N: '10' } },
                      },
                    },
                  ],
                }),
              ),
          ])
          done.push(outcome)
        }
      } finally {
        transferring = false
      }
      return done
    })()

    const reader = async () => {
      const seen: RaceOutcome<number>[] = []
      while (transferring) {
        const [outcome] = await raceRequests([
          async () => {
            const res = await ddb.send(
              new TransactGetItemsCommand({
                TransactItems: [a, b].map((pk) => ({ Get: { TableName: hashTableDef.name, Key: { pk: { S: pk } } } })),
              }),
            )
            return res.Responses!.reduce((sum, r) => sum + Number(r.Item!.balance.N), 0)
          },
        ])
        seen.push(outcome)
      }
      return seen
    }

    const [written, ...readers] = await Promise.all([transfers, reader(), reader(), reader()])
    const reads = readers.flat()

    // A read that overlaps a transfer is either refused or sees both halves.
    const totals = reads.flatMap((o) => (o.ok ? [o.value] : []))
    expect(totals.length).toBeGreaterThanOrEqual(1)
    expect(new Set(totals)).toEqual(new Set([200]))
    for (const o of reads) {
      if (o.ok) continue
      for (const code of cancellationCodes(o)) expect(['TransactionConflict', 'None']).toContain(code)
    }
    for (const o of written) {
      if (o.ok) continue
      for (const code of cancellationCodes(o)) expect(['TransactionConflict', 'None']).toContain(code)
    }

    const balances = [Number((await read(a))!.balance.N), Number((await read(b))!.balance.N)]
    expect(balances[0] + balances[1]).toBe(200)
  })
})
