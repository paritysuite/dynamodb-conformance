import {
  GetItemCommand,
  UpdateItemCommand,
  type AttributeValue,
  type UpdateItemCommandInput,
} from '@aws-sdk/client-dynamodb'
import { ddb } from '../../../src/client.js'
import { declareTables, compositeIndexedTableDef, cleanupItems } from '../../../src/helpers.js'

declareTables(compositeIndexedTableDef)

const TABLE = compositeIndexedTableDef.name

// An UpdateItem made only of REMOVE or DELETE, on a key that holds no item,
// stores nothing (tests/tier1/updateItem/missingItem.test.ts). On a table with
// local and global secondary indexes it is still answered like a write:
//
// - It is billed the 1-unit minimum, all of it on the table. No index is
//   touched, so INDEXES carries the Table arm and no index map at all, where a
//   write that reaches the indexes lists each one.
// - ReturnItemCollectionMetrics SIZE is answered for the partition the key
//   belongs to, although the update wrote nothing there, and whether or not
//   the partition holds any item.
//
// Captured on real DynamoDB in eu-west-2 and us-west-2 (2026-11-30), on a
// provisioned and an on-demand table of this shape, with the same answers.
describe('UpdateItem — an update that stores nothing, on a table with secondary indexes', { tags: ['update-item', 'data-plane', 'gsi', 'lsi'] }, () => {
  const used: Record<string, AttributeValue>[] = []
  let counter = 0
  /** A key in a partition no other test writes, remembered for the clean-up. */
  function fresh(): Record<string, AttributeValue> {
    const key = { pk: { S: `upd-idx-missing-${counter++}` }, sk: { S: 'a' } }
    used.push(key)
    return key
  }

  afterAll(async () => {
    await cleanupItems(TABLE, used)
  })

  const update = (Key: Record<string, AttributeValue>, input: Partial<UpdateItemCommandInput>) =>
    ddb.send(new UpdateItemCommand({ TableName: TABLE, Key, ...input }))

  async function stored(Key: Record<string, AttributeValue>): Promise<Record<string, AttributeValue> | undefined> {
    const res = await ddb.send(new GetItemCommand({ TableName: TABLE, Key, ConsistentRead: true }))
    return res.Item
  }

  // `lsi1sk` is a key of three of the table's four indexes. Removing it from an
  // item that is not there costs the indexes nothing either.
  const STATEMENTS: Partial<UpdateItemCommandInput>[] = [
    { UpdateExpression: 'REMOVE a' },
    { UpdateExpression: 'REMOVE lsi1sk' },
    { UpdateExpression: 'DELETE a :members', ExpressionAttributeValues: { ':members': { SS: ['x'] } } },
  ]

  it('is billed 1 unit on the table and nothing on any index', async () => {
    for (const statement of STATEMENTS) {
      const key = fresh()
      const indexes = await update(key, { ...statement, ReturnConsumedCapacity: 'INDEXES' })
      expect(indexes.ConsumedCapacity?.TableName).toBe(TABLE)
      expect(indexes.ConsumedCapacity?.CapacityUnits).toBe(1)
      expect(indexes.ConsumedCapacity?.Table).toEqual({ CapacityUnits: 1 })
      expect(indexes.ConsumedCapacity?.LocalSecondaryIndexes).toBeUndefined()
      expect(indexes.ConsumedCapacity?.GlobalSecondaryIndexes).toBeUndefined()

      const total = await update(key, { ...statement, ReturnConsumedCapacity: 'TOTAL' })
      expect(total.ConsumedCapacity).toEqual({ TableName: TABLE, CapacityUnits: 1 })

      const none = await update(key, statement)
      expect(none.ConsumedCapacity).toBeUndefined()

      expect(await stored(key)).toBeUndefined()
    }
  })

  it('reports ItemCollectionMetrics for the partition under SIZE, and not otherwise', async () => {
    for (const statement of STATEMENTS) {
      const key = fresh()
      const sized = await update(key, { ...statement, ReturnItemCollectionMetrics: 'SIZE' })
      // The collection is named by its partition key alone, and one that holds
      // nothing falls in the lowest range, as a small one does.
      expect(sized.ItemCollectionMetrics).toEqual({
        ItemCollectionKey: { pk: key.pk },
        SizeEstimateRangeGB: [0, 1],
      })

      const none = await update(key, { ...statement, ReturnItemCollectionMetrics: 'NONE' })
      expect(none.ItemCollectionMetrics).toBeUndefined()
      const omitted = await update(key, statement)
      expect(omitted.ItemCollectionMetrics).toBeUndefined()

      expect(await stored(key)).toBeUndefined()
    }
  })

  it('answers the same beside another item in the partition', async () => {
    const sibling = fresh()
    await update(sibling, {
      UpdateExpression: 'SET lsi1sk = :l, lsi2sk = :m',
      ExpressionAttributeValues: { ':l': { S: 'l' }, ':m': { S: 'm' } },
    })
    const key = { pk: sibling.pk, sk: { S: 'missing' } }

    const res = await update(key, {
      UpdateExpression: 'REMOVE lsi1sk',
      ReturnConsumedCapacity: 'INDEXES',
      ReturnItemCollectionMetrics: 'SIZE',
    })
    expect(res.ConsumedCapacity?.CapacityUnits).toBe(1)
    expect(res.ConsumedCapacity?.Table).toEqual({ CapacityUnits: 1 })
    expect(res.ConsumedCapacity?.LocalSecondaryIndexes).toBeUndefined()
    expect(res.ConsumedCapacity?.GlobalSecondaryIndexes).toBeUndefined()
    expect(res.ItemCollectionMetrics).toEqual({
      ItemCollectionKey: { pk: key.pk },
      SizeEstimateRangeGB: [0, 1],
    })
    expect(await stored(key)).toBeUndefined()
  })

  // The contrast that gives the missing index maps their meaning: the same
  // request shape, with something to store, lists every index it reaches.
  it('lists each index once a SET creates the item with the index keys', async () => {
    const key = fresh()
    const res = await update(key, {
      UpdateExpression: 'SET lsi1sk = :l, lsi2sk = :m',
      ExpressionAttributeValues: { ':l': { S: 'l' }, ':m': { S: 'm' } },
      ReturnConsumedCapacity: 'INDEXES',
    })
    expect(res.ConsumedCapacity?.CapacityUnits).toBe(5)
    expect(res.ConsumedCapacity?.Table).toEqual({ CapacityUnits: 1 })
    expect(res.ConsumedCapacity?.LocalSecondaryIndexes).toEqual({
      lsi1: { CapacityUnits: 1 },
      lsi2: { CapacityUnits: 1 },
    })
    expect(res.ConsumedCapacity?.GlobalSecondaryIndexes).toEqual({
      gsi1: { CapacityUnits: 1 },
      gsi2: { CapacityUnits: 1 },
    })
  })
})
