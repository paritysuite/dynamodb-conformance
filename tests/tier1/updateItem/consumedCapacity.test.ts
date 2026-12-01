import {
  PutItemCommand,
  UpdateItemCommand,
  type AttributeValue,
  type UpdateItemCommandInput,
} from '@aws-sdk/client-dynamodb'
import { ddb } from '../../../src/client.js'
import { declareTables, hashTableDef, cleanupItems } from '../../../src/helpers.js'

declareTables(hashTableDef)

// An UpdateItem is billed like any other write: the item's size rounded up to
// the next 1 KB, taking the larger of the image before the update and the image
// after it. The size is the bytes of every attribute name plus every value. It
// is the item that is measured, not what the expression spells out, so an update
// that shrinks a 6,000-byte item to 1,000 bytes costs 6.
//
// Figures measured against real DynamoDB in eu-west-2 and us-west-2 (2026-11-29);
// an on-demand and a provisioned table report the same ones. Every case starts
// from a key nothing has written to, because an earlier image would be billed too.
describe('UpdateItem — ConsumedCapacity is billed in 1 KB steps on the larger image', { tags: ['update-item', 'data-plane'] }, () => {
  const keys: Record<string, AttributeValue>[] = []
  let counter = 0

  /** A partition key no earlier case or attempt has written, always 10 characters. */
  function freshPk(): string {
    const pk = `cc-upd-${String(counter++).padStart(3, '0')}`
    keys.push({ pk: { S: pk } })
    return pk
  }

  /** The filler that brings a `{pk, d}` item to exactly `bytes`. */
  function filler(pk: string, bytes: number): AttributeValue {
    return { S: 'x'.repeat(bytes - 'pk'.length - pk.length - 'd'.length) }
  }

  async function seed(pk: string, bytes: number): Promise<void> {
    await ddb.send(new PutItemCommand({
      TableName: hashTableDef.name,
      Item: { pk: { S: pk }, d: filler(pk, bytes) },
    }))
  }

  async function update(pk: string, extra: Partial<UpdateItemCommandInput>) {
    const res = await ddb.send(new UpdateItemCommand({
      TableName: hashTableDef.name,
      Key: { pk: { S: pk } },
      ReturnConsumedCapacity: 'TOTAL',
      ...extra,
    }))
    return res.ConsumedCapacity
  }

  /** Set `d` so the whole item comes to `bytes`, and return the units charged. */
  async function resizeUnits(pk: string, bytes: number): Promise<number | undefined> {
    const cc = await update(pk, {
      UpdateExpression: 'SET d = :v',
      ExpressionAttributeValues: { ':v': filler(pk, bytes) },
    })
    return cc?.CapacityUnits
  }

  afterAll(async () => {
    await cleanupItems(hashTableDef.name, keys)
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/update-item-creates-and-grows-items-across-the-1kb-write-capacity-boundary
  it('creating an item costs 1 unit at 1,024 bytes and 2 at 1,025', async () => {
    expect(await resizeUnits(freshPk(), 1024)).toBe(1)

    // The same step under INDEXES, on a table with no secondary index: the Table
    // arm carries the whole charge and there is no index map.
    const pk = freshPk()
    const cc = await update(pk, {
      UpdateExpression: 'SET d = :v',
      ExpressionAttributeValues: { ':v': filler(pk, 1025) },
      ReturnConsumedCapacity: 'INDEXES',
    })
    expect(cc?.TableName).toBe(hashTableDef.name)
    expect(cc?.CapacityUnits).toBe(2)
    expect(cc?.Table).toEqual({ CapacityUnits: 2 })
    expect(cc?.GlobalSecondaryIndexes).toBeUndefined()
    expect(cc?.LocalSecondaryIndexes).toBeUndefined()
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/update-item-creates-and-grows-items-across-the-1kb-write-capacity-boundary
  it('growing an item to exactly 1,024 bytes costs 1, and one byte further costs 2', async () => {
    const pk = freshPk()
    await seed(pk, 100)
    expect(await resizeUnits(pk, 1024)).toBe(1)
    expect(await resizeUnits(pk, 1025)).toBe(2)
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/deep-dynamodb-2-shrinking-update-charges-larger-image
  it('shrinking a 6,000-byte item to 1,000 costs 6, the next small update 1, and growing back 6', async () => {
    const pk = freshPk()
    await seed(pk, 6000)
    expect(await resizeUnits(pk, 1000)).toBe(6)
    expect(await resizeUnits(pk, 990)).toBe(1)
    expect(await resizeUnits(pk, 6000)).toBe(6)
  })

  it('removing a 6,000-byte attribute costs 6, and the same REMOVE again costs 1', async () => {
    const pk = freshPk()
    await seed(pk, 6000)
    const first = await update(pk, { UpdateExpression: 'REMOVE d' })
    expect(first?.CapacityUnits).toBe(6)
    // Nothing is left but the key, and removing an attribute that is not there
    // changes nothing: the charge falls to the 1-unit minimum.
    const second = await update(pk, { UpdateExpression: 'REMOVE d' })
    expect(second?.CapacityUnits).toBe(1)
  })
})
