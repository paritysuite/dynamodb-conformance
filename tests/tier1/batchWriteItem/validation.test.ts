import {
  BatchGetItemCommand,
  BatchWriteItemCommand,
  type AttributeValue,
  type BatchWriteItemCommandInput,
  type WriteRequest,
} from '@aws-sdk/client-dynamodb'
import { ddb } from '../../../src/client.js'
import {
  hashTableDef,
  hashNTableDef,
  expectDynamoError,
  declareTables,
  absentTableName,
  cleanupItems,
} from '../../../src/helpers.js'

declareTables(hashTableDef, hashNTableDef)

describe('BatchWriteItem — validation', { tags: ['batch', 'data-plane', 'negative-path'] }, () => {
  it('rejects more than 25 items', async () => {
    const items = Array.from({ length: 26 }, (_, i) => ({
      PutRequest: {
        Item: { pk: { S: `bw-limit-${i}` } },
      },
    }))

    await expectDynamoError(
      () => ddb.send(
        new BatchWriteItemCommand({
          RequestItems: { [hashTableDef.name]: items },
        }),
      ),
      'ValidationException',
    )
  })

  it('rejects empty RequestItems', async () => {
    await expectDynamoError(
      () => ddb.send(
        new BatchWriteItemCommand({
          RequestItems: {},
        }),
      ),
      'ValidationException',
    )
  })

  it('rejects writes to a non-existent table', async () => {
    await expectDynamoError(
      () => ddb.send(
        new BatchWriteItemCommand({
          RequestItems: {
            [absentTableName('nonexistent_table')]: [
              {
                PutRequest: { Item: { pk: { S: 'test' } } },
              },
            ],
          },
        }),
      ),
      'ResourceNotFoundException',
    )
  })

  it('rejects duplicate keys in the same table batch', async () => {
    await expectDynamoError(
      () => ddb.send(new BatchWriteItemCommand({
        RequestItems: {
          [hashTableDef.name]: [
            { PutRequest: { Item: { pk: { S: 'dup-key' }, val: { S: 'first' } } } },
            { PutRequest: { Item: { pk: { S: 'dup-key' }, val: { S: 'second' } } } },
          ],
        },
      })),
      'ValidationException',
    )
  })

  it('rejects a key-less item with a 400 ValidationException, not a 500', async () => {
    try {
      await ddb.send(
        new BatchWriteItemCommand({
          RequestItems: {
            [hashTableDef.name]: [
              { PutRequest: { Item: { notkey: { S: 'x' } } } },
            ],
          },
        }),
      )
      expect.unreachable('should have thrown')
    } catch (e) {
      // A too-lenient target returns 500 InternalError here; AWS rejects with
      // a 400 ValidationException for the schema-mismatched item.
      const err = e as { name?: string; $metadata?: { httpStatusCode?: number } }
      expect(err.name).toBe('ValidationException')
      expect(err.$metadata?.httpStatusCode).toBe(400)
    }
  })

  // A table key attribute whose value has the wrong type, is non-scalar, or is
  // an empty string is rejected. BatchWriteItem validates the item up front, so
  // every variant is a top-level ValidationException for the whole request -
  // there is no cancellation path here, unlike TransactWriteItems. Exact
  // strings are pinned in tests/tier3/error-messages/batchWriteItem.test.ts.
  it('rejects a wrong-typed table key value', async () => {
    await expectDynamoError(
      () => ddb.send(
        new BatchWriteItemCommand({
          RequestItems: {
            [hashTableDef.name]: [
              { PutRequest: { Item: { pk: { N: '5' } } } },
            ],
          },
        }),
      ),
      'ValidationException',
      /does not match the schema/,
    )
  })

  it('rejects a non-scalar table key value', async () => {
    await expectDynamoError(
      () => ddb.send(
        new BatchWriteItemCommand({
          RequestItems: {
            [hashTableDef.name]: [
              { PutRequest: { Item: { pk: { L: [{ S: 'x' }] } } } },
            ],
          },
        }),
      ),
      'ValidationException',
      /does not match the schema/,
    )
  })

  it('rejects an empty-string table key value', async () => {
    await expectDynamoError(
      () => ddb.send(
        new BatchWriteItemCommand({
          RequestItems: {
            [hashTableDef.name]: [
              { PutRequest: { Item: { pk: { S: '' } } } },
            ],
          },
        }),
      ),
      'ValidationException',
      /empty string value/i,
    )
  })
})

// The 25-write limit counts every write in the request. A table's list that is
// over 25 on its own breaks a constraint on that list, and is reported in the
// `validation error detected` form. 26 writes shared between two tables break
// no constraint on either list, and the request is refused later with a
// sentence of its own. Only a member constraint is reported ahead of that
// count. Everything else gives way to it, a key written twice included, which
// is where BatchWriteItem parts from BatchGetItem: there a duplicate key is
// reported ahead of the count.
// Captured in eu-west-2 and us-west-2, 2026-11-30.
describe('BatchWriteItem — more than 25 writes across two tables', { tags: ['batch', 'data-plane', 'negative-path'] }, () => {
  type Item = Record<string, AttributeValue>

  const HASH = hashTableDef.name
  const HASH_N = hashNTableDef.name
  const TOO_MANY = /^Too many items requested for the BatchWriteItem call$/

  const put = (Item: Item): WriteRequest => ({ PutRequest: { Item } })
  const stringKeys = (n: number): Item[] => Array.from({ length: n }, (_, i) => ({ pk: { S: `bw-spread-${i}` } }))
  const numberKeys = (n: number): Item[] => Array.from({ length: n }, (_, i) => ({ pk: { N: String(7200000 + i) } }))
  const stringPuts = (n: number): WriteRequest[] => stringKeys(n).map(put)
  const numberPuts = (n: number): WriteRequest[] => numberKeys(n).map(put)

  const send = (RequestItems: BatchWriteItemCommandInput['RequestItems'], extra: Partial<BatchWriteItemCommandInput> = {}) =>
    () => ddb.send(new BatchWriteItemCommand({ RequestItems, ...extra }))

  afterAll(async () => {
    await cleanupItems(HASH, stringKeys(26))
    await cleanupItems(HASH_N, numberKeys(13))
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/batch-write-item-aggregate-25-item-limit-spans-every-table-in-the-call
  it('refuses 13 writes for one table beside 13 for another, and writes neither', async () => {
    await expectDynamoError(
      send({ [HASH]: stringPuts(13), [HASH_N]: numberPuts(13) }),
      'ValidationException',
      TOO_MANY,
    )

    const stored = await ddb.send(
      new BatchGetItemCommand({
        RequestItems: {
          [HASH]: { Keys: stringKeys(13), ConsistentRead: true },
          [HASH_N]: { Keys: numberKeys(13), ConsistentRead: true },
        },
      }),
    )
    expect(stored.Responses).toEqual({ [HASH]: [], [HASH_N]: [] })
  })

  it('reports a list that is over 25 on its own, not the count across tables', async () => {
    // How the request is echoed in front of the constraint is not the same on
    // every host, so only the constraint is matched.
    await expectDynamoError(
      send({ [HASH]: stringPuts(26), [HASH_N]: numberPuts(1) }),
      'ValidationException',
      /^1 validation error detected: Value .*Member must have length less than or equal to 25/s,
    )
  })

  it('reports an unknown ReturnConsumedCapacity or ReturnItemCollectionMetrics ahead of the count', async () => {
    const RequestItems = { [HASH]: stringPuts(13), [HASH_N]: numberPuts(13) }

    await expectDynamoError(
      send(RequestItems, { ReturnConsumedCapacity: 'BOGUS' as any }),
      'ValidationException',
      /^1 validation error detected: Value 'BOGUS' at 'returnConsumedCapacity' failed to satisfy constraint: Member must satisfy enum value set: \[INDEXES, TOTAL, NONE\]$/,
    )
    await expectDynamoError(
      send(RequestItems, { ReturnItemCollectionMetrics: 'BOGUS2' as any }),
      'ValidationException',
      /^1 validation error detected: Value 'BOGUS2' at 'returnItemCollectionMetrics' failed to satisfy constraint: Member must satisfy enum value set: \[SIZE, NONE\]$/,
    )
  })

  it('reports the count ahead of a key written twice', async () => {
    // At 25 writes or fewer this request is refused for the duplicate.
    await expectDynamoError(
      send({ [HASH]: [...stringPuts(12), stringPuts(1)[0]], [HASH_N]: numberPuts(13) }),
      'ValidationException',
      TOO_MANY,
    )
  })

  it('reports the count ahead of an item that does not fit its table', async () => {
    for (const misfit of [{ pk: { N: '1' } }, { other: { S: 'x' } }] as Item[]) {
      await expectDynamoError(
        send({ [HASH]: [...stringPuts(12), put(misfit)], [HASH_N]: numberPuts(13) }),
        'ValidationException',
        TOO_MANY,
      )
    }
  })

  it('reports the count ahead of a table that does not exist', async () => {
    // At 25 writes or fewer this request is a ResourceNotFoundException.
    await expectDynamoError(
      send({ [HASH]: stringPuts(13), [absentTableName('bw_spread_missing')]: stringPuts(13) }),
      'ValidationException',
      TOO_MANY,
    )
  })
})
