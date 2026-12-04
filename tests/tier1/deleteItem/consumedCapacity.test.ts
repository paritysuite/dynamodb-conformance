import {
  PutItemCommand,
  DeleteItemCommand,
  ConditionalCheckFailedException,
  type AttributeValue,
  type DeleteItemCommandInput,
} from '@aws-sdk/client-dynamodb'
import { ddb } from '../../../src/client.js'
import { indeterminateFrom } from '../../../src/indeterminate.js'
import { declareTables, hashTableDef, cleanupItems } from '../../../src/helpers.js'

declareTables(hashTableDef)

// A DeleteItem is billed on the item it removes: that item's size rounded up to
// the next 1 KB, with a 1-unit minimum when the key holds nothing. The request
// carries only the key, so the figure can only come from the stored item.
//
// Figures measured against real DynamoDB in eu-west-2 and us-west-2 (2026-11-29).
// The cases sized with a string filler were also measured on a provisioned
// table, with the same results.
describe('DeleteItem — ConsumedCapacity is billed on the item removed', { tags: ['delete-item', 'data-plane'] }, () => {
  const keys: Record<string, AttributeValue>[] = []
  let counter = 0

  /** A partition key no earlier case or attempt has written, always 10 characters. */
  function freshPk(): string {
    const pk = `cc-del-${String(counter++).padStart(3, '0')}`
    keys.push({ pk: { S: pk } })
    return pk
  }

  /** Write a `{pk, d}` item of exactly `bytes` and return its key value. */
  async function seed(bytes: number): Promise<string> {
    const pk = freshPk()
    await ddb.send(new PutItemCommand({
      TableName: hashTableDef.name,
      Item: { pk: { S: pk }, d: { S: 'x'.repeat(bytes - 'pk'.length - pk.length - 'd'.length) } },
    }))
    return pk
  }

  async function del(pk: string, extra: Partial<DeleteItemCommandInput> = {}) {
    const res = await ddb.send(new DeleteItemCommand({
      TableName: hashTableDef.name,
      Key: { pk: { S: pk } },
      ReturnConsumedCapacity: 'TOTAL',
      ...extra,
    }))
    return res.ConsumedCapacity
  }

  afterAll(async () => {
    await cleanupItems(hashTableDef.name, keys)
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/delete-item-write-capacity-billed-on-deleted-item-size
  it('deleting a 1,024-byte item costs 1 unit and a 1,025-byte item costs 2', async () => {
    expect((await del(await seed(1024)))?.CapacityUnits).toBe(1)
    expect((await del(await seed(1025)))?.CapacityUnits).toBe(2)
  })

  it('deleting a 5,000-byte item costs 5, and a key holding nothing costs 1', async () => {
    const pk = await seed(5000)
    expect((await del(pk))?.CapacityUnits).toBe(5)
    // The same request again finds nothing to remove.
    expect((await del(pk))?.CapacityUnits).toBe(1)

    // A key that was never written, under INDEXES: the Table arm carries the
    // minimum and there is no index map.
    const cc = await del(freshPk(), { ReturnConsumedCapacity: 'INDEXES' })
    expect(cc?.TableName).toBe(hashTableDef.name)
    expect(cc?.CapacityUnits).toBe(1)
    expect(cc?.Table).toEqual({ CapacityUnits: 1 })
    expect(cc?.GlobalSecondaryIndexes).toBeUndefined()
    expect(cc?.LocalSecondaryIndexes).toBeUndefined()
  })

  // A 37-digit Number is 19 bytes for its digits plus 1, and a Binary Set adds
  // nothing to the raw bytes of its members. Everything but `b` comes to 37 bytes:
  //   pk 2 + 10, n 1 + 20, b 1, bs 2 + 1
  // ported from aws-emulator-evaluation-suite: dynamodb/delete-item-write-capacity-billed-on-mixed-number-binary-set-item-size
  it('sizes Number, Binary and Binary Set members of the deleted item to the byte', async () => {
    async function seedMixed(bytes: number): Promise<string> {
      const pk = freshPk()
      await ddb.send(new PutItemCommand({
        TableName: hashTableDef.name,
        Item: {
          pk: { S: pk },
          n: { N: '1234567890123456789012345678901234567' },
          b: { B: new Uint8Array(bytes - 37).fill(7) },
          bs: { BS: [new Uint8Array([9])] },
        },
      }))
      return pk
    }
    expect((await del(await seedMixed(1024)))?.CapacityUnits).toBe(1)
    expect((await del(await seedMixed(1025)))?.CapacityUnits).toBe(2)
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/delete-item-conditional-check-failure-response-carries-no-consumed-capacity
  it('a refused conditional delete reports no ConsumedCapacity and leaves the item', async () => {
    const pk = await seed(3000)

    let thrown: unknown
    try {
      await del(pk, { ConditionExpression: 'attribute_not_exists(pk)' })
    } catch (e) {
      thrown = e
    }
    if (indeterminateFrom(thrown)) throw thrown
    expect(thrown).toBeInstanceOf(ConditionalCheckFailedException)
    expect('ConsumedCapacity' in (thrown as object)).toBe(false)

    // The 3,000 bytes are still there to be billed, and a condition that passes
    // adds nothing to the charge.
    const cc = await del(pk, { ConditionExpression: 'attribute_exists(pk)' })
    expect(cc?.CapacityUnits).toBe(3)
  })
})
