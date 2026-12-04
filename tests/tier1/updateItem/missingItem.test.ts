import {
  UpdateItemCommand,
  GetItemCommand,
  type AttributeValue,
  type ReturnValue,
  type UpdateItemCommandInput,
} from '@aws-sdk/client-dynamodb'
import { ddb } from '../../../src/client.js'
import { declareTables, hashTableDef, cleanupItems, expectDynamoError } from '../../../src/helpers.js'

declareTables(hashTableDef)

// UpdateItem on a key that holds no item creates the item only when the update
// has something to store. SET and ADD write a value, so they create it. REMOVE
// and DELETE only take things away, and an update made of nothing else is
// accepted and leaves the key as empty as it found it.
//
// Captured on real DynamoDB in eu-west-2 and us-west-2 (2026-11-29), with the
// same answers in both.

const RETURN_VALUES: ReturnValue[] = ['NONE', 'ALL_OLD', 'ALL_NEW', 'UPDATED_OLD', 'UPDATED_NEW']

describe('UpdateItem — on a key that holds no item', { tags: ['update-item', 'data-plane'] }, () => {
  const used: string[] = []
  /** A key no other test writes, remembered for the clean-up. */
  function fresh(name: string): Record<string, AttributeValue> {
    const pk = `upd-missing-${name}`
    used.push(pk)
    return { pk: { S: pk } }
  }

  afterAll(async () => {
    await cleanupItems(hashTableDef.name, used.map((pk) => ({ pk: { S: pk } })))
  })

  const update = (Key: Record<string, AttributeValue>, input: Partial<UpdateItemCommandInput>) =>
    ddb.send(new UpdateItemCommand({ TableName: hashTableDef.name, Key, ...input }))

  async function stored(Key: Record<string, AttributeValue>): Promise<Record<string, AttributeValue> | undefined> {
    const res = await ddb.send(new GetItemCommand({ TableName: hashTableDef.name, Key, ConsistentRead: true }))
    return res.Item
  }

  it('accepts a REMOVE and creates nothing, whatever ReturnValues asks for', async () => {
    for (const ReturnValues of RETURN_VALUES) {
      const key = fresh(`remove-${ReturnValues}`)
      const res = await update(key, { UpdateExpression: 'REMOVE a', ReturnValues })
      expect(res.Attributes).toBeUndefined()
      expect(await stored(key)).toBeUndefined()
    }
  })

  it('accepts a DELETE from a set and creates nothing, whatever ReturnValues asks for', async () => {
    for (const ReturnValues of RETURN_VALUES) {
      const key = fresh(`delete-${ReturnValues}`)
      const res = await update(key, {
        UpdateExpression: 'DELETE a :members',
        ExpressionAttributeValues: { ':members': { SS: ['x'] } },
        ReturnValues,
      })
      expect(res.Attributes).toBeUndefined()
      expect(await stored(key)).toBeUndefined()
    }
  })

  it('creates nothing for several REMOVE and DELETE clauses, or under a condition that holds', async () => {
    const several = fresh('several')
    await update(several, {
      UpdateExpression: 'REMOVE a, b.c DELETE d :members',
      ExpressionAttributeValues: { ':members': { NS: ['1'] } },
    })
    expect(await stored(several)).toBeUndefined()

    // The condition is true of a key with no item, so the update goes ahead,
    // and going ahead still stores nothing.
    const conditional = fresh('conditional')
    await update(conditional, { UpdateExpression: 'REMOVE a', ConditionExpression: 'attribute_not_exists(pk)' })
    expect(await stored(conditional)).toBeUndefined()
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/update-item-delete-string-operand-on-absent-item
  it('refuses a DELETE whose operand is not a set, and creates nothing', async () => {
    for (const [name, operand, type] of [
      ['string', { S: 'x' }, 'STRING'],
      ['number', { N: '1' }, 'NUMBER'],
    ] as const) {
      const key = fresh(`delete-${name}`)
      await expectDynamoError(
        () => update(key, { UpdateExpression: 'DELETE a :operand', ExpressionAttributeValues: { ':operand': operand } }),
        'ValidationException',
        `Invalid UpdateExpression: Incorrect operand type for operator or function; operator: DELETE, operand type: ${type}, typeSet: ALLOWED_FOR_DELETE_OPERAND`,
      )
      expect(await stored(key)).toBeUndefined()
    }
  })

  it('creates the item when ADD has a value to store', async () => {
    const set = fresh('add-set')
    const added = await update(set, {
      UpdateExpression: 'ADD a :members',
      ExpressionAttributeValues: { ':members': { SS: ['x'] } },
      ReturnValues: 'ALL_NEW',
    })
    expect(added.Attributes).toEqual({ ...set, a: { SS: ['x'] } })
    expect(await stored(set)).toEqual({ ...set, a: { SS: ['x'] } })

    const number = fresh('add-number')
    const counted = await update(number, {
      UpdateExpression: 'ADD a :n',
      ExpressionAttributeValues: { ':n': { N: '5' } },
      ReturnValues: 'UPDATED_NEW',
    })
    expect(counted.Attributes).toEqual({ a: { N: '5' } })
    expect(await stored(number)).toEqual({ ...number, a: { N: '5' } })
  })

  it('creates the item with what SET wrote when a REMOVE sits beside it', async () => {
    const key = fresh('set-and-remove')
    const res = await update(key, {
      UpdateExpression: 'SET a = :v REMOVE b',
      ExpressionAttributeValues: { ':v': { S: 'v' } },
      ReturnValues: 'ALL_NEW',
    })
    expect(res.Attributes).toEqual({ ...key, a: { S: 'v' } })
    expect(await stored(key)).toEqual({ ...key, a: { S: 'v' } })
  })
})
