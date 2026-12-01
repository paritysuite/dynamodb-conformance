import {
  PutItemCommand,
  GetItemCommand,
  UpdateItemCommand,
  DeleteItemCommand,
  type AttributeValue,
  type ExpectedAttributeValue,
} from '@aws-sdk/client-dynamodb'
import { ddb } from '../../../src/client.js'
import { declareTables, hashTableDef, cleanupItems, expectDynamoError } from '../../../src/helpers.js'

declareTables(hashTableDef)

// no negative-path: acceptance-mixed (asserts accepted and rejected cases)
describe('Legacy API — Expected (legacy ConditionExpression)', { tags: ['put-item', 'delete-item', 'legacy', 'data-plane'] }, () => {
  const keys = [
    { pk: { S: 'expected-1' } },
    { pk: { S: 'expected-2' } },
    { pk: { S: 'expected-3' } },
    { pk: { S: 'expected-4' } },
    { pk: { S: 'expected-5' } },
    { pk: { S: 'expected-6' } },
    { pk: { S: 'expected-7' } },
    { pk: { S: 'expected-8' } },
    { pk: { S: 'expected-9' } },
  ]

  afterAll(async () => {
    await cleanupItems(hashTableDef.name, keys)
  })

  it('PutItem with Expected Exists:false succeeds when item does not exist', async () => {
    await ddb.send(
      new PutItemCommand({
        TableName: hashTableDef.name,
        Item: { pk: { S: 'expected-1' }, data: { S: 'created' } },
        Expected: {
          pk: { Exists: false },
        },
      }),
    )

    const got = await ddb.send(
      new GetItemCommand({
        TableName: hashTableDef.name,
        Key: { pk: { S: 'expected-1' } },
        ConsistentRead: true,
      }),
    )
    expect(got.Item).toBeDefined()
    expect(got.Item!.data.S).toBe('created')
  })

  it('PutItem with Expected Exists:false fails when item already exists', async () => {
    // Ensure item exists
    await ddb.send(
      new PutItemCommand({
        TableName: hashTableDef.name,
        Item: { pk: { S: 'expected-2' }, data: { S: 'existing' } },
      }),
    )

    await expectDynamoError(
      () =>
        ddb.send(
          new PutItemCommand({
            TableName: hashTableDef.name,
            Item: { pk: { S: 'expected-2' }, data: { S: 'overwrite' } },
            Expected: {
              pk: { Exists: false },
            },
          }),
        ),
      'ConditionalCheckFailedException',
    )
  })

  it('PutItem with Expected ComparisonOperator EQ succeeds on match', async () => {
    await ddb.send(
      new PutItemCommand({
        TableName: hashTableDef.name,
        Item: { pk: { S: 'expected-3' }, status: { S: 'active' } },
      }),
    )

    await ddb.send(
      new PutItemCommand({
        TableName: hashTableDef.name,
        Item: { pk: { S: 'expected-3' }, status: { S: 'updated' } },
        Expected: {
          status: {
            ComparisonOperator: 'EQ',
            AttributeValueList: [{ S: 'active' }],
          },
        },
      }),
    )

    const got = await ddb.send(
      new GetItemCommand({
        TableName: hashTableDef.name,
        Key: { pk: { S: 'expected-3' } },
        ConsistentRead: true,
      }),
    )
    expect(got.Item!.status.S).toBe('updated')
  })

  it('PutItem with Expected ComparisonOperator EQ fails on mismatch', async () => {
    await ddb.send(
      new PutItemCommand({
        TableName: hashTableDef.name,
        Item: { pk: { S: 'expected-4' }, status: { S: 'active' } },
      }),
    )

    await expectDynamoError(
      () =>
        ddb.send(
          new PutItemCommand({
            TableName: hashTableDef.name,
            Item: { pk: { S: 'expected-4' }, status: { S: 'changed' } },
            Expected: {
              status: {
                ComparisonOperator: 'EQ',
                AttributeValueList: [{ S: 'wrong-value' }],
              },
            },
          }),
        ),
      'ConditionalCheckFailedException',
    )
  })

  it('DeleteItem with Expected Exists:true succeeds when attr exists', async () => {
    await ddb.send(
      new PutItemCommand({
        TableName: hashTableDef.name,
        Item: { pk: { S: 'expected-5' }, data: { S: 'to-delete' } },
      }),
    )

    await ddb.send(
      new DeleteItemCommand({
        TableName: hashTableDef.name,
        Key: { pk: { S: 'expected-5' } },
        Expected: {
          data: { Exists: true, Value: { S: 'to-delete' } },
        },
      }),
    )

    const got = await ddb.send(
      new GetItemCommand({
        TableName: hashTableDef.name,
        Key: { pk: { S: 'expected-5' } },
        ConsistentRead: true,
      }),
    )
    expect(got.Item).toBeUndefined()
  })

  it('DeleteItem with Expected Exists:false fails when attr exists', async () => {
    await ddb.send(
      new PutItemCommand({
        TableName: hashTableDef.name,
        Item: { pk: { S: 'expected-6' }, data: { S: 'present' } },
      }),
    )

    await expectDynamoError(
      () =>
        ddb.send(
          new DeleteItemCommand({
            TableName: hashTableDef.name,
            Key: { pk: { S: 'expected-6' } },
            Expected: {
              data: { Exists: false },
            },
          }),
        ),
      'ConditionalCheckFailedException',
    )
  })

  it('PutItem with ConditionalOperator AND — both conditions must pass', async () => {
    await ddb.send(
      new PutItemCommand({
        TableName: hashTableDef.name,
        Item: { pk: { S: 'expected-7' }, status: { S: 'active' }, role: { S: 'admin' } },
      }),
    )

    // Both match — should succeed
    await ddb.send(
      new PutItemCommand({
        TableName: hashTableDef.name,
        Item: { pk: { S: 'expected-7' }, status: { S: 'done' }, role: { S: 'admin' } },
        Expected: {
          status: {
            ComparisonOperator: 'EQ',
            AttributeValueList: [{ S: 'active' }],
          },
          role: {
            ComparisonOperator: 'EQ',
            AttributeValueList: [{ S: 'admin' }],
          },
        },
        ConditionalOperator: 'AND',
      }),
    )

    // One mismatches — should fail
    await expectDynamoError(
      () =>
        ddb.send(
          new PutItemCommand({
            TableName: hashTableDef.name,
            Item: { pk: { S: 'expected-7' }, status: { S: 'fail' }, role: { S: 'admin' } },
            Expected: {
              status: {
                ComparisonOperator: 'EQ',
                AttributeValueList: [{ S: 'active' }],
              },
              role: {
                ComparisonOperator: 'EQ',
                AttributeValueList: [{ S: 'admin' }],
              },
            },
            ConditionalOperator: 'AND',
          }),
        ),
      'ConditionalCheckFailedException',
    )
  })

  it('PutItem with ConditionalOperator OR — either condition can pass', async () => {
    await ddb.send(
      new PutItemCommand({
        TableName: hashTableDef.name,
        Item: { pk: { S: 'expected-8' }, status: { S: 'active' }, role: { S: 'user' } },
      }),
    )

    // First matches, second doesn't — should succeed with OR
    await ddb.send(
      new PutItemCommand({
        TableName: hashTableDef.name,
        Item: { pk: { S: 'expected-8' }, status: { S: 'updated' }, role: { S: 'user' } },
        Expected: {
          status: {
            ComparisonOperator: 'EQ',
            AttributeValueList: [{ S: 'active' }],
          },
          role: {
            ComparisonOperator: 'EQ',
            AttributeValueList: [{ S: 'admin' }],
          },
        },
        ConditionalOperator: 'OR',
      }),
    )

    const got = await ddb.send(
      new GetItemCommand({
        TableName: hashTableDef.name,
        Key: { pk: { S: 'expected-8' } },
        ConsistentRead: true,
      }),
    )
    expect(got.Item!.status.S).toBe('updated')
  })

  it('Mixing Expected with ConditionExpression throws ValidationException', async () => {
    await expectDynamoError(
      () =>
        ddb.send(
          new PutItemCommand({
            TableName: hashTableDef.name,
            Item: { pk: { S: 'expected-9' }, data: { S: 'test' } },
            Expected: {
              pk: { Exists: false },
            },
            ConditionExpression: 'attribute_not_exists(pk)',
          }),
        ),
      'ValidationException',
    )
  })

  it('Expected with ComparisonOperator BEGINS_WITH succeeds on match', async () => {
    await ddb.send(
      new PutItemCommand({
        TableName: hashTableDef.name,
        Item: { pk: { S: 'expected-9' }, name: { S: 'hello-world' } },
      }),
    )

    await ddb.send(
      new PutItemCommand({
        TableName: hashTableDef.name,
        Item: { pk: { S: 'expected-9' }, name: { S: 'hello-updated' } },
        Expected: {
          name: {
            ComparisonOperator: 'BEGINS_WITH',
            AttributeValueList: [{ S: 'hello' }],
          },
        },
      }),
    )

    const got = await ddb.send(
      new GetItemCommand({
        TableName: hashTableDef.name,
        Key: { pk: { S: 'expected-9' } },
        ConsistentRead: true,
      }),
    )
    expect(got.Item!.name.S).toBe('hello-updated')
  })
})

// Expected's comparators against an attribute the item does not have. NULL and
// NE hold, and NOT_NULL and CONTAINS do not, as their names suggest. NOT_CONTAINS
// does not hold either: it is not the negation of CONTAINS. It needs an
// attribute to look in, so a write guarded by it is refused when the attribute
// is missing. The expression form disagrees: `NOT contains(a, :v)` is true of
// the same item, and the same write goes through.
//
// Captured on real DynamoDB in eu-west-2 and us-west-2 (2026-11-30), with the
// same answers in both and on PutItem, UpdateItem and DeleteItem alike.
//
// no negative-path: acceptance-mixed (asserts accepted and rejected cases)
describe('Legacy API — Expected against a missing attribute', { tags: ['put-item', 'update-item', 'delete-item', 'legacy', 'data-plane'] }, () => {
  type Item = Record<string, AttributeValue>
  const OPERATIONS = ['PutItem', 'UpdateItem', 'DeleteItem'] as const
  type Operation = (typeof OPERATIONS)[number]

  const used: Item[] = []
  /** A key no other test writes, remembered for the clean-up. */
  function fresh(name: string): Item {
    const key = { pk: { S: `expected-missing-${name}` } }
    used.push(key)
    return key
  }

  afterAll(async () => {
    await cleanupItems(hashTableDef.name, used)
  })

  async function stored(Key: Item): Promise<Item | undefined> {
    const res = await ddb.send(new GetItemCommand({ TableName: hashTableDef.name, Key, ConsistentRead: true }))
    return res.Item
  }

  /** The write each operation makes when `Expected` lets it through. */
  function write(operation: Operation, key: Item, condition: ExpectedAttributeValue): Promise<unknown> {
    const Expected = { a: condition }
    switch (operation) {
      case 'PutItem':
        return ddb.send(new PutItemCommand({ TableName: hashTableDef.name, Item: { ...key, marker: { S: 'applied' } }, Expected }))
      case 'UpdateItem':
        return ddb.send(
          new UpdateItemCommand({
            TableName: hashTableDef.name,
            Key: key,
            AttributeUpdates: { marker: { Action: 'PUT', Value: { S: 'applied' } } },
            Expected,
          }),
        )
      case 'DeleteItem':
        return ddb.send(new DeleteItemCommand({ TableName: hashTableDef.name, Key: key, Expected }))
    }
  }

  /** What the key holds once the operation has been applied to `before`. */
  function applied(operation: Operation, key: Item, before: Item): Item | undefined {
    if (operation === 'DeleteItem') return undefined
    return operation === 'PutItem' ? { ...key, marker: { S: 'applied' } } : { ...before, marker: { S: 'applied' } }
  }

  const NOT_CONTAINS_X: ExpectedAttributeValue = { ComparisonOperator: 'NOT_CONTAINS', AttributeValueList: [{ S: 'x' }] }

  it('NOT_CONTAINS refuses the write when the item lacks the attribute', async () => {
    for (const operation of OPERATIONS) {
      const key = fresh(`not-contains-${operation}`)
      const before = { ...key, other: { S: 'o' } }
      await ddb.send(new PutItemCommand({ TableName: hashTableDef.name, Item: before }))

      await expectDynamoError(
        () => write(operation, key, NOT_CONTAINS_X),
        'ConditionalCheckFailedException',
        'The conditional request failed',
      )
      expect(await stored(key)).toEqual(before)
    }
  })

  it('NOT_CONTAINS refuses the write when the key holds no item, and creates nothing', async () => {
    for (const operation of OPERATIONS) {
      const key = fresh(`not-contains-no-item-${operation}`)
      await expectDynamoError(
        () => write(operation, key, NOT_CONTAINS_X),
        'ConditionalCheckFailedException',
        'The conditional request failed',
      )
      expect(await stored(key)).toBeUndefined()
    }
  })

  it('the expression form NOT contains() lets the same write through', async () => {
    const condition = { ConditionExpression: 'NOT contains(a, :v)' }
    const v = { ':v': { S: 'x' } }
    const before = (key: Item) => ({ ...key, other: { S: 'o' } })

    const put = fresh('expression-PutItem')
    await ddb.send(new PutItemCommand({ TableName: hashTableDef.name, Item: before(put) }))
    await ddb.send(
      new PutItemCommand({
        TableName: hashTableDef.name,
        Item: { ...put, marker: { S: 'applied' } },
        ...condition,
        ExpressionAttributeValues: v,
      }),
    )
    expect(await stored(put)).toEqual({ ...put, marker: { S: 'applied' } })

    const updated = fresh('expression-UpdateItem')
    await ddb.send(new PutItemCommand({ TableName: hashTableDef.name, Item: before(updated) }))
    await ddb.send(
      new UpdateItemCommand({
        TableName: hashTableDef.name,
        Key: updated,
        UpdateExpression: 'SET marker = :m',
        ...condition,
        ExpressionAttributeValues: { ...v, ':m': { S: 'applied' } },
      }),
    )
    expect(await stored(updated)).toEqual({ ...before(updated), marker: { S: 'applied' } })

    const deleted = fresh('expression-DeleteItem')
    await ddb.send(new PutItemCommand({ TableName: hashTableDef.name, Item: before(deleted) }))
    await ddb.send(
      new DeleteItemCommand({ TableName: hashTableDef.name, Key: deleted, ...condition, ExpressionAttributeValues: v }),
    )
    expect(await stored(deleted)).toBeUndefined()
  })

  // The control for the two refusals above: with an attribute to look in,
  // NOT_CONTAINS holds when the operand is not in it and fails when it is, for a
  // substring of a string and for a member of a set.
  // ported from aws-emulator-evaluation-suite: dynamodb/legacy-expected-contains-in-null-comparator-matrix
  it('NOT_CONTAINS judges a stored string or set by whether it holds the operand', async () => {
    const cases: [string, AttributeValue, boolean][] = [
      ['string-without', { S: 'hello world' }, true],
      ['string-with', { S: 'has x in it' }, false],
      ['set-without', { SS: ['p'] }, true],
      ['set-with', { SS: ['x'] }, false],
    ]
    for (const [name, a, holds] of cases) {
      for (const operation of OPERATIONS) {
        const key = fresh(`not-contains-${name}-${operation}`)
        const before = { ...key, a }
        await ddb.send(new PutItemCommand({ TableName: hashTableDef.name, Item: before }))

        if (holds) {
          await write(operation, key, NOT_CONTAINS_X)
          expect(await stored(key)).toEqual(applied(operation, key, before))
        } else {
          await expectDynamoError(
            () => write(operation, key, NOT_CONTAINS_X),
            'ConditionalCheckFailedException',
            'The conditional request failed',
          )
          expect(await stored(key)).toEqual(before)
        }
      }
    }
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/legacy-expected-contains-in-null-comparator-matrix
  it('NULL and NE hold of a missing attribute, NOT_NULL and CONTAINS do not', async () => {
    const comparators: [string, ExpectedAttributeValue, boolean][] = [
      ['NULL', { ComparisonOperator: 'NULL' }, true],
      ['NE', { ComparisonOperator: 'NE', AttributeValueList: [{ S: 'x' }] }, true],
      ['NOT_NULL', { ComparisonOperator: 'NOT_NULL' }, false],
      ['CONTAINS', { ComparisonOperator: 'CONTAINS', AttributeValueList: [{ S: 'x' }] }, false],
    ]
    for (const [name, condition, holds] of comparators) {
      for (const operation of OPERATIONS) {
        const key = fresh(`${name}-${operation}`)
        const before = { ...key, other: { S: 'o' } }
        await ddb.send(new PutItemCommand({ TableName: hashTableDef.name, Item: before }))

        if (holds) {
          await write(operation, key, condition)
          expect(await stored(key)).toEqual(applied(operation, key, before))
        } else {
          await expectDynamoError(() => write(operation, key, condition), 'ConditionalCheckFailedException')
          expect(await stored(key)).toEqual(before)
        }
      }
    }
  })
})
