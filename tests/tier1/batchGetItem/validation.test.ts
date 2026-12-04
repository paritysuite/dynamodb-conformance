import { BatchGetItemCommand, type AttributeValue, type BatchGetItemCommandInput } from '@aws-sdk/client-dynamodb'
import { ddb } from '../../../src/client.js'
import { declareTables, hashTableDef, hashNTableDef, expectDynamoError, absentTableName } from '../../../src/helpers.js'

declareTables(hashTableDef, hashNTableDef)

describe('BatchGetItem — validation', { tags: ['batch', 'data-plane', 'negative-path'] }, () => {
  it('rejects more than 100 keys', async () => {
    const keys = Array.from({ length: 101 }, (_, i) => ({
      pk: { S: `bg-limit-${i}` },
    }))

    await expectDynamoError(
      () => ddb.send(
        new BatchGetItemCommand({
          RequestItems: {
            [hashTableDef.name]: { Keys: keys, ConsistentRead: true },
          },
        }),
      ),
      'ValidationException',
    )
  })

  it('rejects empty RequestItems', async () => {
    await expectDynamoError(
      () => ddb.send(
        new BatchGetItemCommand({
          RequestItems: {},
        }),
      ),
      'ValidationException',
    )
  })

  it('rejects reads from a non-existent table', async () => {
    await expectDynamoError(
      () => ddb.send(
        new BatchGetItemCommand({
          RequestItems: {
            [absentTableName('nonexistent_table')]: {
              Keys: [{ pk: { S: 'test' } }],
            },
          },
        }),
      ),
      'ResourceNotFoundException',
    )
  })

  it('rejects duplicate keys in the same batch', async () => {
    await expectDynamoError(
      () => ddb.send(
        new BatchGetItemCommand({
          RequestItems: {
            [hashTableDef.name]: {
              Keys: [{ pk: { S: 'same' } }, { pk: { S: 'same' } }],
              ConsistentRead: true,
            },
          },
        }),
      ),
      'ValidationException',
      'Provided list of item keys contains duplicates',
    )
  })
})

// The 100-key limit counts every key in the request. A Keys list that is over
// 100 on its own breaks a constraint on that list, and is reported in the
// `validation error detected` form. 101 keys shared between two tables break
// no constraint on either list, and the request is refused later with a
// sentence of its own. What else is wrong with the request decides which
// refusal comes back: a fault the request shows by itself (a member
// constraint, an expression that does not parse, a key given twice) is
// reported ahead of the count, and the count ahead of anything that needs the
// table (whether it exists, whether a key fits its schema).
// Captured in eu-west-2 and us-west-2, 2026-11-30.
describe('BatchGetItem — more than 100 keys across two tables', { tags: ['batch', 'data-plane', 'negative-path'] }, () => {
  type Key = Record<string, AttributeValue>

  const HASH = hashTableDef.name
  const HASH_N = hashNTableDef.name
  const TOO_MANY = /^Too many items requested for the BatchGetItem call$/

  const stringKeys = (n: number): Key[] => Array.from({ length: n }, (_, i) => ({ pk: { S: `bg-spread-${i}` } }))
  const numberKeys = (n: number): Key[] => Array.from({ length: n }, (_, i) => ({ pk: { N: String(7100000 + i) } }))

  const send = (RequestItems: BatchGetItemCommandInput['RequestItems'], extra: Partial<BatchGetItemCommandInput> = {}) =>
    () => ddb.send(new BatchGetItemCommand({ RequestItems, ...extra }))

  // ported from aws-emulator-evaluation-suite: dynamodb/batch-get-item-key-cap-is-aggregate-across-tables-rejected
  it('refuses 51 keys for one table beside 50 for another', async () => {
    await expectDynamoError(
      send({ [HASH]: { Keys: stringKeys(51) }, [HASH_N]: { Keys: numberKeys(50) } }),
      'ValidationException',
      TOO_MANY,
    )
  })

  it('reports a Keys list that is over 100 on its own, not the count across tables', async () => {
    await expectDynamoError(
      send({ [HASH]: { Keys: stringKeys(101) }, [HASH_N]: { Keys: numberKeys(1) } }),
      'ValidationException',
      `1 validation error detected: Value at 'RequestItems.${HASH}.member.Keys' failed to satisfy constraint: Member must have length less than or equal to 100`,
    )
  })

  it('reports an unknown ReturnConsumedCapacity ahead of the count', async () => {
    await expectDynamoError(
      send(
        { [HASH]: { Keys: stringKeys(51) }, [HASH_N]: { Keys: numberKeys(50) } },
        { ReturnConsumedCapacity: 'BOGUS' as any },
      ),
      'ValidationException',
      /^1 validation error detected: Value 'BOGUS' at 'returnConsumedCapacity' failed to satisfy constraint: Member must satisfy enum value set: \[INDEXES, TOTAL, NONE\]$/,
    )
  })

  it('reports a malformed table name ahead of the count', async () => {
    // The whole request is echoed in front of the constraint, all 101 keys of it.
    await expectDynamoError(
      send({ [HASH]: { Keys: stringKeys(51) }, 'bad!name': { Keys: stringKeys(50) } }),
      'ValidationException',
      /^1 validation error detected: Value '.+' at 'requestItems' failed to satisfy constraint: Map keys must satisfy constraint: \[Member must have length less than or equal to 255, Member must have length greater than or equal to 3, Member must satisfy regular expression pattern: \[a-zA-Z0-9_.-\]\+\]$/,
    )
  })

  it('reports a key given twice ahead of the count', async () => {
    const duplicated = [...stringKeys(50), stringKeys(1)[0]]

    await expectDynamoError(
      send({ [HASH]: { Keys: duplicated }, [HASH_N]: { Keys: numberKeys(50) } }),
      'ValidationException',
      /^Provided list of item keys contains duplicates$/,
    )
    // The duplicate is found without the table: it is still the answer when
    // the table holding it does not exist.
    await expectDynamoError(
      send({ [absentTableName('bg_spread_missing')]: { Keys: duplicated }, [HASH_N]: { Keys: numberKeys(50) } }),
      'ValidationException',
      /^Provided list of item keys contains duplicates$/,
    )
  })

  it('reports a ProjectionExpression that does not parse ahead of the count', async () => {
    await expectDynamoError(
      send({ [HASH]: { Keys: stringKeys(51), ProjectionExpression: 'a,,b' }, [HASH_N]: { Keys: numberKeys(50) } }),
      'ValidationException',
      /^Invalid ProjectionExpression: Syntax error; token: ",", near: ",,b"$/,
    )
  })

  it('reports the count ahead of a key that does not fit its table', async () => {
    // Each of these is refused for the key alone at 100 keys or fewer.
    for (const misfit of [{ pk: { N: '1' } }, { other: { S: 'x' } }, {}] as Key[]) {
      await expectDynamoError(
        send({ [HASH]: { Keys: [...stringKeys(50), misfit] }, [HASH_N]: { Keys: numberKeys(50) } }),
        'ValidationException',
        TOO_MANY,
      )
    }
  })

  it('reports the count ahead of a table that does not exist', async () => {
    const missing = absentTableName('bg_spread_missing')

    // At 100 keys or fewer this request is a ResourceNotFoundException.
    await expectDynamoError(
      send({ [HASH]: { Keys: stringKeys(51) }, [missing]: { Keys: stringKeys(50) } }),
      'ValidationException',
      TOO_MANY,
    )
    await expectDynamoError(
      send({ [missing]: { Keys: stringKeys(51) }, [absentTableName('bg_spread_missing_2')]: { Keys: stringKeys(50) } }),
      'ValidationException',
      TOO_MANY,
    )
  })
})
