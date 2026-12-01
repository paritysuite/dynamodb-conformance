import {
  GetItemCommand,
  PutItemCommand,
  TransactWriteItemsCommand,
  TransactionCanceledException,
  type AttributeValue,
  type Update,
} from '@aws-sdk/client-dynamodb'
import { ddb } from '../../../src/client.js'
import { skipUnlessSupported } from '../../../src/infra.js'
import { declareTables, hashTableDef, cleanupItems, expectDynamoError } from '../../../src/helpers.js'

declareTables(hashTableDef)

const TABLE = hashTableDef.name

type Key = Record<string, AttributeValue>
type UpdateBody = Omit<Update, 'TableName' | 'Key'>

const used: Key[] = []
/** A key no other test writes, remembered for the clean-up. */
function fresh(name: string): Key {
  const key = { pk: { S: `tw-upd-missing-${name}` } }
  used.push(key)
  return key
}

async function stored(Key: Key): Promise<Record<string, AttributeValue> | undefined> {
  const res = await ddb.send(new GetItemCommand({ TableName: TABLE, Key, ConsistentRead: true }))
  return res.Item
}

/**
 * One Update beside a Put on another key. The Put is the witness: it is stored
 * only if the transaction committed, which is what separates "committed and
 * stored nothing" from "never ran".
 */
function withWitness(key: Key, update: UpdateBody, witness: Key): TransactWriteItemsCommand {
  return new TransactWriteItemsCommand({
    TransactItems: [
      { Update: { TableName: TABLE, Key: key, ...update } },
      { Put: { TableName: TABLE, Item: { ...witness, marker: { S: 'committed' } } } },
    ],
  })
}

afterAll(async () => {
  await cleanupItems(TABLE, used)
})

// An Update inside a transaction follows the rule UpdateItem follows on a key
// that holds no item: the item is created only when the update has a value to
// store. REMOVE and DELETE only take things away, so an Update made of nothing
// else commits with the rest of the transaction and leaves its key empty. No
// key-only item appears.
//
// Captured on real DynamoDB in eu-west-2 and us-west-2 (2026-11-30), with the
// same answers in both. tests/tier1/updateItem/missingItem.test.ts pins the
// same statements on UpdateItem.
describe('TransactWriteItems — Update on a key that holds no item', { tags: ['transactions', 'data-plane'] }, () => {
  // An empty TransactItems is rejected by any target that implements the
  // operation, so this separates "not implemented" from "implemented".
  skipUnlessSupported(() => ddb.send(new TransactWriteItemsCommand({ TransactItems: [] })))

  it('commits a REMOVE and creates nothing', async () => {
    const key = fresh('remove')
    const witness = fresh('remove-witness')
    await ddb.send(withWitness(key, { UpdateExpression: 'REMOVE a' }, witness))
    expect(await stored(witness)).toEqual({ ...witness, marker: { S: 'committed' } })
    expect(await stored(key)).toBeUndefined()
  })

  it('commits a DELETE from a set and creates nothing', async () => {
    const key = fresh('delete')
    const witness = fresh('delete-witness')
    await ddb.send(
      withWitness(
        key,
        { UpdateExpression: 'DELETE a :members', ExpressionAttributeValues: { ':members': { SS: ['x'] } } },
        witness,
      ),
    )
    expect(await stored(witness)).toEqual({ ...witness, marker: { S: 'committed' } })
    expect(await stored(key)).toBeUndefined()
  })

  it('creates nothing when the Update is the only action in the transaction', async () => {
    const removed = fresh('remove-alone')
    await ddb.send(
      new TransactWriteItemsCommand({
        TransactItems: [{ Update: { TableName: TABLE, Key: removed, UpdateExpression: 'REMOVE a' } }],
      }),
    )
    expect(await stored(removed)).toBeUndefined()

    const deleted = fresh('delete-alone')
    await ddb.send(
      new TransactWriteItemsCommand({
        TransactItems: [
          {
            Update: {
              TableName: TABLE,
              Key: deleted,
              UpdateExpression: 'DELETE a :members',
              ExpressionAttributeValues: { ':members': { SS: ['x'] } },
            },
          },
        ],
      }),
    )
    expect(await stored(deleted)).toBeUndefined()
  })

  it('creates nothing for several REMOVE and DELETE clauses, or under a condition that holds', async () => {
    const several = fresh('several')
    const severalWitness = fresh('several-witness')
    await ddb.send(
      withWitness(
        several,
        {
          UpdateExpression: 'REMOVE a, b.c DELETE d :members',
          ExpressionAttributeValues: { ':members': { NS: ['1'] } },
        },
        severalWitness,
      ),
    )
    expect(await stored(severalWitness)).toBeDefined()
    expect(await stored(several)).toBeUndefined()

    // The condition is true of a key with no item, so the Update goes ahead,
    // and going ahead still stores nothing.
    const conditional = fresh('conditional')
    const conditionalWitness = fresh('conditional-witness')
    await ddb.send(
      withWitness(
        conditional,
        { UpdateExpression: 'REMOVE a', ConditionExpression: 'attribute_not_exists(pk)' },
        conditionalWitness,
      ),
    )
    expect(await stored(conditionalWitness)).toBeDefined()
    expect(await stored(conditional)).toBeUndefined()
  })

  it('creates the item when SET or ADD has a value to store, with or without a REMOVE beside it', async () => {
    const set = fresh('set-and-remove')
    const added = fresh('add')
    await ddb.send(
      new TransactWriteItemsCommand({
        TransactItems: [
          {
            Update: {
              TableName: TABLE,
              Key: set,
              UpdateExpression: 'SET a = :v REMOVE b',
              ExpressionAttributeValues: { ':v': { S: 'v' } },
            },
          },
          {
            Update: {
              TableName: TABLE,
              Key: added,
              UpdateExpression: 'ADD a :members',
              ExpressionAttributeValues: { ':members': { SS: ['x'] } },
            },
          },
        ],
      }),
    )
    expect(await stored(set)).toEqual({ ...set, a: { S: 'v' } })
    expect(await stored(added)).toEqual({ ...added, a: { SS: ['x'] } })
  })
})

// DELETE takes a set. An operand of any other type is a fault in the expression
// itself, found before any item is read, so the answer does not depend on what
// the key holds: a set, an item without the attribute, or nothing at all. Inside
// a transaction it is a ValidationException for the whole request, not a
// cancellation, and no action in the transaction is applied.
//
// The message names the operand's type in upper case for every type but binary,
// which is spelled "Binary".
//
// Captured on real DynamoDB in eu-west-2 and us-west-2 (2026-11-30).
describe('TransactWriteItems — Update with a DELETE operand that is not a set', { tags: ['transactions', 'data-plane', 'negative-path'] }, () => {
  // An empty TransactItems is rejected by any target that implements the
  // operation, so this separates "not implemented" from "implemented".
  skipUnlessSupported(() => ddb.send(new TransactWriteItemsCommand({ TransactItems: [] })))

  const refusal = (type: string) =>
    `Invalid UpdateExpression: Incorrect operand type for operator or function; operator: DELETE, operand type: ${type}, typeSet: ALLOWED_FOR_DELETE_OPERAND`

  const deleteWith = (operand: AttributeValue): UpdateBody => ({
    UpdateExpression: 'DELETE a :operand',
    ExpressionAttributeValues: { ':operand': operand },
  })

  it('refuses a string operand whatever the key holds, and applies nothing', async () => {
    const states: [string, Record<string, AttributeValue> | undefined][] = [
      ['set', { a: { SS: ['x'] } }],
      ['no-attribute', { other: { S: 'o' } }],
      ['no-item', undefined],
    ]
    for (const [name, attributes] of states) {
      const key = fresh(`string-${name}`)
      const witness = fresh(`string-${name}-witness`)
      const before = attributes && { ...key, ...attributes }
      if (before) await ddb.send(new PutItemCommand({ TableName: TABLE, Item: before }))

      await expectDynamoError(
        () => ddb.send(withWitness(key, deleteWith({ S: 'x' }), witness)),
        'ValidationException',
        refusal('STRING'),
      )
      expect(await stored(key)).toEqual(before)
      expect(await stored(witness)).toBeUndefined()
    }
  })

  it('names the type of each operand that is not a set', async () => {
    const key = fresh('operand-types')
    const before = { ...key, a: { SS: ['x'] } }
    await ddb.send(new PutItemCommand({ TableName: TABLE, Item: before }))

    const operands: [string, AttributeValue][] = [
      ['NUMBER', { N: '1' }],
      ['Binary', { B: new Uint8Array([1]) }],
      ['BOOL', { BOOL: true }],
      ['NULL', { NULL: true }],
      ['LIST', { L: [{ S: 'x' }] }],
      ['MAP', { M: { k: { S: 'x' } } }],
    ]
    for (const [type, operand] of operands) {
      await expectDynamoError(
        () =>
          ddb.send(
            new TransactWriteItemsCommand({
              TransactItems: [{ Update: { TableName: TABLE, Key: key, ...deleteWith(operand) } }],
            }),
          ),
        'ValidationException',
        refusal(type),
      )
    }
    expect(await stored(key)).toEqual(before)
  })

  // The opposite case, for contrast. A set of the wrong member type is a valid
  // operand, so the expression passes validation and the fault is only found
  // against the stored value: that cancels the transaction with a reason.
  it('cancels instead when the operand is a set of another member type', async () => {
    const key = fresh('set-type')
    const before = { ...key, a: { SS: ['x'] } }
    await ddb.send(new PutItemCommand({ TableName: TABLE, Item: before }))

    let reasons: TransactionCanceledException['CancellationReasons']
    await expectDynamoError(async () => {
      try {
        await ddb.send(
          new TransactWriteItemsCommand({
            TransactItems: [{ Update: { TableName: TABLE, Key: key, ...deleteWith({ NS: ['1'] }) } }],
          }),
        )
      } catch (e) {
        if (e instanceof TransactionCanceledException) reasons = e.CancellationReasons
        throw e
      }
    }, 'TransactionCanceledException')
    expect(reasons).toEqual([
      { Code: 'ValidationError', Message: 'An operand in the update expression has an incorrect data type' },
    ])
    expect(await stored(key)).toEqual(before)
  })
})
