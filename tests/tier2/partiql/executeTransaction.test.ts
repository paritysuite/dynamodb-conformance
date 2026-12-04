import { randomUUID } from 'node:crypto'
import {
  ExecuteTransactionCommand,
  ExecuteStatementCommand,
  PutItemCommand,
  GetItemCommand,
} from '@aws-sdk/client-dynamodb'
import { ddb } from '../../../src/client.js'
import { declinesPartiql, probeSupport, skipIfDeclined, SUPPORTED, type ProbeOutcome } from '../../../src/probe.js'
import { declareTables, hashTableDef, cleanupItems, expectDynamoError } from '../../../src/helpers.js'

declareTables(hashTableDef)

describe('ExecuteTransaction — PartiQL', { tags: ['partiql', 'data-plane'] }, () => {
  let supported = true
  let probe: ProbeOutcome = SUPPORTED

  const keysToCleanup: Record<string, { S: string }>[] = []

  beforeAll(async () => {
    // isUnsupportedFault is the suite's definition of "not implemented", so a
    // target signalling it any recognised way (including HTTP 501) skips here
    // rather than failing every PartiQL test. UnrecognizedClientException is
    // kept alongside it: it is a credentials rejection, not an unsupported
    // fault, but it is how at least one target declines PartiQL.
    probe = await probeSupport(async () => {
      await ddb.send(new ExecuteStatementCommand({
        Statement: `SELECT * FROM "${hashTableDef.name}" WHERE pk = 'partiql-canary'`,
      }))
    }, { declines: declinesPartiql })
    supported = probe.kind === 'supported'
  })

  beforeEach((ctx) => skipIfDeclined(ctx, probe))

  afterAll(async () => {
    if (keysToCleanup.length > 0) {
      await cleanupItems(hashTableDef.name, keysToCleanup)
    }
  })

  it('transactional INSERT and UPDATE both succeed atomically', async () => {
    keysToCleanup.push(
      { pk: { S: 'txn-insert-1' } },
      { pk: { S: 'txn-update-1' } },
    )

    // Seed an item for the UPDATE
    await ddb.send(new PutItemCommand({
      TableName: hashTableDef.name,
      Item: { pk: { S: 'txn-update-1' }, data: { S: 'before' } },
    }))

    await ddb.send(new ExecuteTransactionCommand({
      TransactStatements: [
        { Statement: `INSERT INTO "${hashTableDef.name}" VALUE {'pk': 'txn-insert-1', 'data': 'txn-new'}` },
        { Statement: `UPDATE "${hashTableDef.name}" SET data = 'txn-after' WHERE pk = 'txn-update-1'` },
      ],
    }))

    const inserted = await ddb.send(new GetItemCommand({
      TableName: hashTableDef.name,
      Key: { pk: { S: 'txn-insert-1' } },
      ConsistentRead: true,
    }))
    expect(inserted.Item).toBeDefined()
    expect(inserted.Item!.data.S).toBe('txn-new')

    const updated = await ddb.send(new GetItemCommand({
      TableName: hashTableDef.name,
      Key: { pk: { S: 'txn-update-1' } },
      ConsistentRead: true,
    }))
    expect(updated.Item).toBeDefined()
    expect(updated.Item!.data.S).toBe('txn-after')
  })

  it('transaction rolls back on duplicate key INSERT', async () => {
    keysToCleanup.push(
      { pk: { S: 'txn-dup-1' } },
      { pk: { S: 'txn-dup-2' } },
    )

    // Seed an item that will cause the duplicate conflict
    await ddb.send(new PutItemCommand({
      TableName: hashTableDef.name,
      Item: { pk: { S: 'txn-dup-1' }, data: { S: 'existing' } },
    }))

    // Transaction: INSERT duplicate key + INSERT new key
    // The duplicate INSERT should cause the entire transaction to fail
    await expectDynamoError(
      () => ddb.send(new ExecuteTransactionCommand({
        TransactStatements: [
          { Statement: `INSERT INTO "${hashTableDef.name}" VALUE {'pk': 'txn-dup-1', 'data': 'should-fail'}` },
          { Statement: `INSERT INTO "${hashTableDef.name}" VALUE {'pk': 'txn-dup-2', 'data': 'should-rollback'}` },
        ],
      })),
      'TransactionCanceledException',
    )

    // Verify rollback: txn-dup-2 should not exist
    const result = await ddb.send(new GetItemCommand({
      TableName: hashTableDef.name,
      Key: { pk: { S: 'txn-dup-2' } },
      ConsistentRead: true,
    }))
    expect(result.Item).toBeUndefined()

    // Original item should be unchanged
    const original = await ddb.send(new GetItemCommand({
      TableName: hashTableDef.name,
      Key: { pk: { S: 'txn-dup-1' } },
      ConsistentRead: true,
    }))
    expect(original.Item!.data.S).toBe('existing')
  })

  it('multiple INSERTs in one transaction', async () => {
    keysToCleanup.push(
      { pk: { S: 'txn-multi-1' } },
      { pk: { S: 'txn-multi-2' } },
      { pk: { S: 'txn-multi-3' } },
    )

    await ddb.send(new ExecuteTransactionCommand({
      TransactStatements: [
        { Statement: `INSERT INTO "${hashTableDef.name}" VALUE {'pk': 'txn-multi-1', 'data': 'a'}` },
        { Statement: `INSERT INTO "${hashTableDef.name}" VALUE {'pk': 'txn-multi-2', 'data': 'b'}` },
        { Statement: `INSERT INTO "${hashTableDef.name}" VALUE {'pk': 'txn-multi-3', 'data': 'c'}` },
      ],
    }))

    for (const [key, val] of [['txn-multi-1', 'a'], ['txn-multi-2', 'b'], ['txn-multi-3', 'c']]) {
      const result = await ddb.send(new GetItemCommand({
        TableName: hashTableDef.name,
        Key: { pk: { S: key } },
        ConsistentRead: true,
      }))
      expect(result.Item).toBeDefined()
      expect(result.Item!.data.S).toBe(val)
    }
  })

  // ExecuteTransaction takes a ClientRequestToken, like TransactWriteItems. A
  // same-token replay inside the idempotency window returns the stored result
  // rather than re-running the statements, so the write applies exactly once.
  // Capacity accounting mirrors TransactWriteItems: the first call reports the
  // transactional write, the replay a transactional read of the stored result.
  // Values characterised against real DynamoDB (eu-west-2). See #70.
  it('idempotent replay under the same ClientRequestToken does not double-apply', async () => {
    const pk = `txn-idem-${Date.now()}`
    keysToCleanup.push({ pk: { S: pk } })

    // Seed a counter at 0, then increment it by 1 inside a tokenised transaction.
    await ddb.send(new ExecuteStatementCommand({
      Statement: `INSERT INTO "${hashTableDef.name}" VALUE {'pk': '${pk}', 'n': 0}`,
    }))
    const token = `et-idem-token-${Date.now()}`
    const statements = [
      { Statement: `UPDATE "${hashTableDef.name}" SET n = n + 1 WHERE pk = '${pk}'` },
    ]

    const first = await ddb.send(new ExecuteTransactionCommand({
      ClientRequestToken: token,
      ReturnConsumedCapacity: 'INDEXES',
      TransactStatements: statements,
    }))
    const replay = await ddb.send(new ExecuteTransactionCommand({
      ClientRequestToken: token,
      ReturnConsumedCapacity: 'INDEXES',
      TransactStatements: statements,
    }))

    // The increment applied exactly once — a replay, not a second execution.
    const after = await ddb.send(new GetItemCommand({
      TableName: hashTableDef.name,
      Key: { pk: { S: pk } },
      ConsistentRead: true,
    }))
    expect(after.Item!.n.N).toBe('1')

    // ExecuteTransaction reports ConsumedCapacity as a per-table array. The first
    // call is a transactional write (2 WCU, no read); the replay is a
    // transactional read of the stored result (2 RCU, no write).
    const firstEntry = (first.ConsumedCapacity ?? [])[0]
    const replayEntry = (replay.ConsumedCapacity ?? [])[0]
    expect(firstEntry?.WriteCapacityUnits).toBe(2)
    expect(firstEntry?.ReadCapacityUnits).toBeUndefined()
    expect(replayEntry?.ReadCapacityUnits).toBe(2)
    expect(replayEntry?.WriteCapacityUnits).toBeUndefined()
  })

  it('rejects a RETURNING clause inside a transaction statement', async () => {
    const pk = 'txn-ret-reject'
    keysToCleanup.push({ pk: { S: pk } })
    await ddb.send(new PutItemCommand({
      TableName: hashTableDef.name,
      Item: { pk: { S: pk }, data: { S: 'txnold' } },
    }))

    // ExecuteTransaction rejects RETURNING up front with a top-level
    // ValidationException (not a TransactionCanceledException), so no statement
    // in the transaction applies. Characterised against real AWS (eu-west-2).
    // See #102.
    await expectDynamoError(
      () => ddb.send(new ExecuteTransactionCommand({
        TransactStatements: [
          { Statement: `UPDATE "${hashTableDef.name}" SET data = 'txnnew' WHERE pk = '${pk}' RETURNING ALL NEW *` },
        ],
      })),
      'ValidationException',
      /RETURNING clause is not supported in ExecuteTransaction/,
    )

    // The write did not apply — the item is unchanged.
    const after = await ddb.send(new GetItemCommand({
      TableName: hashTableDef.name,
      Key: { pk: { S: pk } },
      ConsistentRead: true,
    }))
    expect(after.Item!.data.S).toBe('txnold')
  })

  it('rejects empty TransactStatements', async () => {
    await expectDynamoError(
      () => ddb.send(new ExecuteTransactionCommand({
        TransactStatements: [],
      })),
      'ValidationException',
    )
  })

  // A ClientRequestToken is tied to the request it was first sent with. Sent
  // again unchanged, the request is a replay: DynamoDB applies nothing and
  // answers from what the first one wrote. Sent again with something changed,
  // it is refused with IdempotentParameterMismatchException.
  //
  // These tests settle what counts as a change. ReturnConsumedCapacity does,
  // although it alters only the response, with one exception: leaving it out
  // is the same request as sending NONE. Another spelling of the same number,
  // in a parameter or in the statement text, is the same request, and so is
  // the same statement with different spacing or keyword case.
  //
  // Every case but the two INSERTs adds to a counter seeded at 0, so a replay
  // leaves it at 1 and a second application would leave it at 2.
  //
  // Captured in eu-west-2 and us-west-2, 2026-11-30.
  describe('ClientRequestToken sent again with a changed request', () => {
    const TABLE = hashTableDef.name
    const MISMATCH = /^Specified idempotent token was used with different request parameters within the idempotency window$/

    let attempt = 0

    /** A partition key no earlier case or attempt has written. */
    function freshPk(label: string): string {
      const pk = `txn-crt-${label}-${attempt++}`
      keysToCleanup.push({ pk: { S: pk } })
      return pk
    }

    /** A fresh key holding a counter at 0. */
    async function seededPk(label: string): Promise<string> {
      const pk = freshPk(label)
      await ddb.send(new PutItemCommand({ TableName: TABLE, Item: { pk: { S: pk }, n: { N: '0' } } }))
      return pk
    }

    async function read(pk: string) {
      const res = await ddb.send(new GetItemCommand({ TableName: TABLE, Key: { pk: { S: pk } }, ConsistentRead: true }))
      return res.Item
    }

    const counter = async (pk: string) => (await read(pk))?.n?.N

    type Setting = 'INDEXES' | 'TOTAL' | 'NONE' | 'absent'

    /** The request member for a setting. 'absent' leaves ReturnConsumedCapacity out of the request. */
    const capacity = (setting: Setting) => (setting === 'absent' ? {} : { ReturnConsumedCapacity: setting })

    /**
     * What a response reports under a setting, for one item under 1 KB on a
     * table with no index: 2 write units for the transactional write, or 2 read
     * units for the replay that reads it back. INDEXES repeats the figure in a
     * Table line, and NONE or no setting reports nothing.
     */
    function reported(setting: Setting, units: 'WriteCapacityUnits' | 'ReadCapacityUnits') {
      if (setting === 'TOTAL') return [{ TableName: TABLE, CapacityUnits: 2, [units]: 2 }]
      if (setting === 'INDEXES') {
        return [{ TableName: TABLE, CapacityUnits: 2, [units]: 2, Table: { CapacityUnits: 2, [units]: 2 } }]
      }
      return undefined
    }

    it.each<[Setting, Setting]>([
      ['INDEXES', 'TOTAL'],
      ['INDEXES', 'NONE'],
      ['INDEXES', 'absent'],
      ['TOTAL', 'INDEXES'],
      ['TOTAL', 'NONE'],
      ['TOTAL', 'absent'],
      ['NONE', 'INDEXES'],
      ['NONE', 'TOTAL'],
      ['absent', 'INDEXES'],
      ['absent', 'TOTAL'],
    ])('refuses a replay whose ReturnConsumedCapacity changes from %s to %s', async (from, to) => {
      const pk = await seededPk(`rcc-${from}-${to}`)
      const token = randomUUID()
      const send = (setting: Setting) =>
        ddb.send(new ExecuteTransactionCommand({
          ClientRequestToken: token,
          ...capacity(setting),
          TransactStatements: [{ Statement: `UPDATE "${TABLE}" SET n = n + 1 WHERE pk = '${pk}'` }],
        }))

      const first = await send(from)
      await expectDynamoError(() => send(to), 'IdempotentParameterMismatchException', MISMATCH)
      // The refusal leaves the token where it was: the first request, sent
      // again, is still answered as a replay, in the shape it asked for.
      const again = await send(from)

      expect(first.ConsumedCapacity).toEqual(reported(from, 'WriteCapacityUnits'))
      expect(again.ConsumedCapacity).toEqual(reported(from, 'ReadCapacityUnits'))
      expect(await counter(pk)).toBe('1')
    })

    it.each<[Setting, Setting]>([
      ['NONE', 'absent'],
      ['absent', 'NONE'],
    ])('accepts a replay whose ReturnConsumedCapacity changes from %s to %s', async (from, to) => {
      const pk = await seededPk(`rcc-${from}-${to}`)
      const token = randomUUID()
      const send = (setting: Setting) =>
        ddb.send(new ExecuteTransactionCommand({
          ClientRequestToken: token,
          ...capacity(setting),
          TransactStatements: [{ Statement: `UPDATE "${TABLE}" SET n = n + 1 WHERE pk = '${pk}'` }],
        }))

      const first = await send(from)
      const replay = await send(to)

      expect(first.ConsumedCapacity).toBeUndefined()
      expect(replay.ConsumedCapacity).toBeUndefined()
      expect(await counter(pk)).toBe('1')
    })

    it.each([
      ['1', '1.0'],
      ['1.0', '1'],
      ['1', '1e0'],
    ])('accepts a replay whose number parameter is the same number, spelt %s then %s', async (firstSpelling, secondSpelling) => {
      const pk = await seededPk('parameter')
      const token = randomUUID()
      const send = (amount: string) =>
        ddb.send(new ExecuteTransactionCommand({
          ClientRequestToken: token,
          ReturnConsumedCapacity: 'TOTAL',
          TransactStatements: [{
            Statement: `UPDATE "${TABLE}" SET n = n + ? WHERE pk = ?`,
            Parameters: [{ N: amount }, { S: pk }],
          }],
        }))

      const first = await send(firstSpelling)
      const replay = await send(secondSpelling)

      expect(first.ConsumedCapacity).toEqual(reported('TOTAL', 'WriteCapacityUnits'))
      expect(replay.ConsumedCapacity).toEqual(reported('TOTAL', 'ReadCapacityUnits'))
      expect(await counter(pk)).toBe('1')
    })

    it.each([
      ['1', '1.0'],
      ['1.0', '1'],
      ['1', '1e0'],
    ])('accepts a replay whose number literal is the same number, spelt %s then %s', async (firstSpelling, secondSpelling) => {
      const pk = await seededPk('literal')
      const token = randomUUID()
      const send = (amount: string) =>
        ddb.send(new ExecuteTransactionCommand({
          ClientRequestToken: token,
          ReturnConsumedCapacity: 'TOTAL',
          TransactStatements: [{ Statement: `UPDATE "${TABLE}" SET n = n + ${amount} WHERE pk = '${pk}'` }],
        }))

      const first = await send(firstSpelling)
      const replay = await send(secondSpelling)

      expect(first.ConsumedCapacity).toEqual(reported('TOTAL', 'WriteCapacityUnits'))
      expect(replay.ConsumedCapacity).toEqual(reported('TOTAL', 'ReadCapacityUnits'))
      expect(await counter(pk)).toBe('1')
    })

    it.each([
      ['number parameter', (amount: string, pk: string) => ({
        Statement: `UPDATE "${TABLE}" SET n = n + ? WHERE pk = ?`,
        Parameters: [{ N: amount }, { S: pk }],
      })],
      ['number literal', (amount: string, pk: string) => ({
        Statement: `UPDATE "${TABLE}" SET n = n + ${amount} WHERE pk = '${pk}'`,
      })],
    ])('refuses a replay whose %s is a different number', async (_label, statement) => {
      const pk = await seededPk('number-changed')
      const token = randomUUID()
      const send = (amount: string) =>
        ddb.send(new ExecuteTransactionCommand({ ClientRequestToken: token, TransactStatements: [statement(amount, pk)] }))

      await send('1')
      await expectDynamoError(() => send('2'), 'IdempotentParameterMismatchException', MISMATCH)

      expect(await counter(pk)).toBe('1')
    })

    it('accepts a replay whose statement differs only in spacing and keyword case', async () => {
      const pk = await seededPk('respelt')
      const token = randomUUID()
      const send = (Statement: string) =>
        ddb.send(new ExecuteTransactionCommand({
          ClientRequestToken: token,
          ReturnConsumedCapacity: 'TOTAL',
          TransactStatements: [{ Statement }],
        }))

      const first = await send(`UPDATE "${TABLE}" SET n = n + 1 WHERE pk = '${pk}'`)
      const respaced = await send(`UPDATE "${TABLE}"  SET n = n + 1 WHERE pk = '${pk}'`)
      const lowerCase = await send(`update "${TABLE}" set n = n + 1 where pk = '${pk}'`)

      expect(first.ConsumedCapacity).toEqual(reported('TOTAL', 'WriteCapacityUnits'))
      expect(respaced.ConsumedCapacity).toEqual(reported('TOTAL', 'ReadCapacityUnits'))
      expect(lowerCase.ConsumedCapacity).toEqual(reported('TOTAL', 'ReadCapacityUnits'))
      expect(await counter(pk)).toBe('1')
    })

    // ported from aws-emulator-evaluation-suite: dynamodb/execute-transaction-client-token-idempotent-mismatch-rejected
    it('refuses a replay with a different parameter value and leaves the first write in place', async () => {
      const pk = freshPk('insert-value')
      const token = randomUUID()
      const send = (value: string) =>
        ddb.send(new ExecuteTransactionCommand({
          ClientRequestToken: token,
          TransactStatements: [{
            Statement: `INSERT INTO "${TABLE}" VALUE {'pk': ?, 'val': ?}`,
            Parameters: [{ S: pk }, { S: value }],
          }],
        }))

      await send('v1')
      // A second INSERT of this key would be cancelled as a duplicate. The
      // replay is accepted because it does not run.
      await send('v1')
      expect(await read(pk)).toEqual({ pk: { S: pk }, val: { S: 'v1' } })

      await expectDynamoError(() => send('v2'), 'IdempotentParameterMismatchException', MISMATCH)
      expect(await read(pk)).toEqual({ pk: { S: pk }, val: { S: 'v1' } })
    })

    // ported from aws-emulator-evaluation-suite: dynamodb/execute-transaction-idempotency
    it('refuses a replay that names a different key and writes nothing under it', async () => {
      const pk = freshPk('insert-key')
      const otherPk = freshPk('insert-other-key')
      const token = randomUUID()
      const send = (key: string) =>
        ddb.send(new ExecuteTransactionCommand({
          ClientRequestToken: token,
          ReturnConsumedCapacity: 'TOTAL',
          TransactStatements: [{
            Statement: `INSERT INTO "${TABLE}" VALUE {'pk': ?, 'v': ?}`,
            Parameters: [{ S: key }, { N: '1' }],
          }],
        }))

      const first = await send(pk)
      const replay = await send(pk)
      expect(first.ConsumedCapacity).toEqual(reported('TOTAL', 'WriteCapacityUnits'))
      expect(replay.ConsumedCapacity).toEqual(reported('TOTAL', 'ReadCapacityUnits'))
      expect(await read(pk)).toEqual({ pk: { S: pk }, v: { N: '1' } })

      await expectDynamoError(() => send(otherPk), 'IdempotentParameterMismatchException', MISMATCH)
      expect(await read(otherPk)).toBeUndefined()
    })
  })
})
