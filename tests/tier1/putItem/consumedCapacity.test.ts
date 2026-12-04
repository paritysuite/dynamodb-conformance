import {
  PutItemCommand,
  GetItemCommand,
  QueryCommand,
  ScanCommand,
  type AttributeValue,
} from '@aws-sdk/client-dynamodb'
import { ddb } from '../../../src/client.js'
import { declareTables, hashTableDef, compositeTableDef, cleanupItems } from '../../../src/helpers.js'

declareTables(hashTableDef, compositeTableDef)

describe('ReturnConsumedCapacity', { tags: ['put-item', 'data-plane'] }, () => {
  const hashKeys = [
    { pk: { S: 'cc-total-1' } },
    { pk: { S: 'cc-none-1' } },
    { pk: { S: 'cc-scan-1' } },
  ]
  const compositeKeys = [
    { pk: { S: 'cc-query-1' }, sk: { S: 'a' } },
  ]

  afterAll(async () => {
    await cleanupItems(hashTableDef.name, hashKeys)
    await cleanupItems(compositeTableDef.name, compositeKeys)
  })

  it('PutItem with TOTAL returns ConsumedCapacity with TableName and CapacityUnits', async () => {
    const result = await ddb.send(
      new PutItemCommand({
        TableName: hashTableDef.name,
        Item: { pk: { S: 'cc-total-1' }, data: { S: 'hello' } },
        ReturnConsumedCapacity: 'TOTAL',
      }),
    )

    expect(result.ConsumedCapacity).toBeDefined()
    expect(result.ConsumedCapacity!.TableName).toBe(hashTableDef.name)
    expect(typeof result.ConsumedCapacity!.CapacityUnits).toBe('number')
    expect(result.ConsumedCapacity!.CapacityUnits).toBeGreaterThan(0)
  })

  it('GetItem with TOTAL returns ConsumedCapacity', async () => {
    await ddb.send(
      new PutItemCommand({
        TableName: hashTableDef.name,
        Item: { pk: { S: 'cc-total-1' }, data: { S: 'hello' } },
      }),
    )

    const result = await ddb.send(
      new GetItemCommand({
        TableName: hashTableDef.name,
        Key: { pk: { S: 'cc-total-1' } },
        ConsistentRead: true,
        ReturnConsumedCapacity: 'TOTAL',
      }),
    )

    expect(result.ConsumedCapacity).toBeDefined()
    expect(result.ConsumedCapacity!.TableName).toBe(hashTableDef.name)
    expect(typeof result.ConsumedCapacity!.CapacityUnits).toBe('number')
    expect(result.ConsumedCapacity!.CapacityUnits).toBeGreaterThan(0)
  })

  it('Query with TOTAL returns ConsumedCapacity', async () => {
    await ddb.send(
      new PutItemCommand({
        TableName: compositeTableDef.name,
        Item: { pk: { S: 'cc-query-1' }, sk: { S: 'a' }, data: { S: 'val' } },
      }),
    )

    const result = await ddb.send(
      new QueryCommand({
        TableName: compositeTableDef.name,
        KeyConditionExpression: 'pk = :pk',
        ExpressionAttributeValues: { ':pk': { S: 'cc-query-1' } },
        ConsistentRead: true,
        ReturnConsumedCapacity: 'TOTAL',
      }),
    )

    expect(result.ConsumedCapacity).toBeDefined()
    expect(result.ConsumedCapacity!.TableName).toBe(compositeTableDef.name)
    expect(typeof result.ConsumedCapacity!.CapacityUnits).toBe('number')
    expect(result.ConsumedCapacity!.CapacityUnits).toBeGreaterThan(0)
  })

  it('Scan with TOTAL returns ConsumedCapacity', async () => {
    await ddb.send(
      new PutItemCommand({
        TableName: hashTableDef.name,
        Item: { pk: { S: 'cc-scan-1' }, data: { S: 'scanme' } },
      }),
    )

    const result = await ddb.send(
      new ScanCommand({
        TableName: hashTableDef.name,
        ReturnConsumedCapacity: 'TOTAL',
      }),
    )

    expect(result.ConsumedCapacity).toBeDefined()
    expect(result.ConsumedCapacity!.TableName).toBe(hashTableDef.name)
    expect(typeof result.ConsumedCapacity!.CapacityUnits).toBe('number')
  })

  it('PutItem with NONE does not return ConsumedCapacity', async () => {
    const result = await ddb.send(
      new PutItemCommand({
        TableName: hashTableDef.name,
        Item: { pk: { S: 'cc-none-1' }, data: { S: 'hello' } },
        ReturnConsumedCapacity: 'NONE',
      }),
    )

    expect(result.ConsumedCapacity).toBeUndefined()
  })
})

// The write-capacity counterpart to the read/update/delete coverage in
// tests/tier1/getItem/consumedCapacity.test.ts: real DynamoDB reports the
// ReadCapacityUnits / WriteCapacityUnits split only on transactional operations, so a
// plain PutItem reports the aggregate CapacityUnits alone — no WriteCapacityUnits — under
// both TOTAL and INDEXES, at the top level and on Table. Magnitude characterised against
// real DynamoDB (eu-west-2). See #69.
describe('ReturnConsumedCapacity — PutItem reports only the aggregate, no write-capacity split', { tags: ['put-item', 'data-plane'] }, () => {
  const keys = [{ pk: { S: 'cc-split-put' } }]

  afterAll(async () => {
    await cleanupItems(hashTableDef.name, keys)
  })

  it('PutItem with TOTAL reports 1 CapacityUnit and no read/write split', async () => {
    const res = await ddb.send(new PutItemCommand({
      TableName: hashTableDef.name,
      Item: { pk: { S: 'cc-split-put' }, data: { S: 'x' } },
      ReturnConsumedCapacity: 'TOTAL',
    }))
    expect(res.ConsumedCapacity!.CapacityUnits).toBe(1)
    expect(res.ConsumedCapacity!.WriteCapacityUnits).toBeUndefined()
    expect(res.ConsumedCapacity!.ReadCapacityUnits).toBeUndefined()
  })

  it('PutItem with INDEXES omits the split at the top level and on Table', async () => {
    const res = await ddb.send(new PutItemCommand({
      TableName: hashTableDef.name,
      Item: { pk: { S: 'cc-split-put' }, data: { S: 'x' } },
      ReturnConsumedCapacity: 'INDEXES',
    }))
    expect(res.ConsumedCapacity!.CapacityUnits).toBe(1)
    expect(res.ConsumedCapacity!.WriteCapacityUnits).toBeUndefined()
    expect(res.ConsumedCapacity!.Table!.CapacityUnits).toBe(1)
    expect(res.ConsumedCapacity!.Table!.WriteCapacityUnits).toBeUndefined()
  })
})

// Write capacity is the item's size rounded up to the next 1 KB. The size is the
// bytes of every attribute name plus every value in its stored form. Figures
// measured against real DynamoDB in eu-west-2 and us-west-2 (2026-11-29). The
// string and Binary cases were also measured on a provisioned table, with the
// same results.
//
// A write to a key that already holds an item is billed on the larger of the two
// images, so every case starts from a key nothing has written to. The keys are all
// the same length, which keeps the byte arithmetic the same from case to case.
describe('ReturnConsumedCapacity — PutItem is billed in 1 KB steps on the larger image', { tags: ['put-item', 'data-plane'] }, () => {
  const keys: Record<string, AttributeValue>[] = []
  let counter = 0

  /** A partition key no earlier case or attempt has written, always 11 characters. */
  function freshPk(): string {
    const pk = `cc-step-${String(counter++).padStart(3, '0')}`
    keys.push({ pk: { S: pk } })
    return pk
  }

  /** An item of exactly `bytes`: the names `pk` and `d`, the key value and a filler. */
  function sizedItem(pk: string, bytes: number): Record<string, AttributeValue> {
    return { pk: { S: pk }, d: { S: 'x'.repeat(bytes - 'pk'.length - pk.length - 'd'.length) } }
  }

  async function putUnits(Item: Record<string, AttributeValue>): Promise<number | undefined> {
    const res = await ddb.send(new PutItemCommand({
      TableName: hashTableDef.name,
      Item,
      ReturnConsumedCapacity: 'TOTAL',
    }))
    return res.ConsumedCapacity?.CapacityUnits
  }

  afterAll(async () => {
    await cleanupItems(hashTableDef.name, keys)
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/put-item-consumed-capacity-pins-1024-byte-boundary-and-overwrite-follows-larger-image
  it('costs 1 unit at 1,024 bytes and 2 at 1,025, and a smaller overwrite still costs 2', async () => {
    expect(await putUnits(sizedItem(freshPk(), 1024))).toBe(1)
    const pk = freshPk()
    expect(await putUnits(sizedItem(pk, 1025))).toBe(2)

    // The key holds 1,025 bytes, so replacing it with 1,024 is billed on the image
    // being replaced. Once both images are 1,024 bytes the charge is 1.
    expect(await putUnits(sizedItem(pk, 1024))).toBe(2)
    expect(await putUnits(sizedItem(pk, 1024))).toBe(1)
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/put-item-overwrite-consumed-capacity-follows-larger-item-image
  it('replacing a 5,600-byte item with a 900-byte one costs 6, then 1, then 6 to grow back', async () => {
    const pk = freshPk()
    expect(await putUnits(sizedItem(pk, 5600))).toBe(6)
    expect(await putUnits(sizedItem(pk, 900))).toBe(6)
    expect(await putUnits(sizedItem(pk, 900))).toBe(1)
    expect(await putUnits(sizedItem(pk, 5600))).toBe(6)
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/consumed-capacity-binary-attribute-counts-raw-bytes-not-base64
  it('sizes a Binary attribute on its raw bytes, not its base64 text', async () => {
    // The names and the key leave 1,010 raw bytes at the boundary. Their base64
    // text is 1,348 characters, so sizing the text would bill both writes 2.
    function binaryItem(bytes: number): Record<string, AttributeValue> {
      const pk = freshPk()
      return { pk: { S: pk }, b: { B: new Uint8Array(bytes - 'pk'.length - pk.length - 'b'.length).fill(7) } }
    }
    expect(await putUnits(binaryItem(1024))).toBe(1)
    expect(await putUnits(binaryItem(1025))).toBe(2)
  })

  // A Number is 1 byte for every two significant digits plus 1, a Boolean or a
  // Null is 1, and a List or a Map is 3 plus 1 for each member on top of the
  // member itself (and, in a Map, the member's name). Everything but the filler
  // comes to 50 bytes here:
  //   pk 2 + 11, n 1 + 2, b 1 + 4, bo 2 + 1, nu 2 + 1,
  //   l 1 + 3 + (1 + 2) + (1 + 2) + (1 + 1), m 1 + 3 + (1 + 1 + 1) + (1 + 1 + 1), f 1
  it('sizes Number, Binary, Boolean, Null, List and Map members to the byte', async () => {
    function mixedItem(fillerBytes: number): Record<string, AttributeValue> {
      return {
        pk: { S: freshPk() },
        n: { N: '42' },
        b: { B: new Uint8Array([1, 2, 3, 4]) },
        bo: { BOOL: true },
        nu: { NULL: true },
        l: { L: [{ S: 'ab' }, { B: new Uint8Array([5, 6]) }, { BOOL: false }] },
        m: { M: { x: { S: 'y' }, z: { NULL: true } } },
        f: { S: 'x'.repeat(fillerBytes) },
      }
    }
    expect(await putUnits(mixedItem(1024 - 50))).toBe(1)
    expect(await putUnits(mixedItem(1025 - 50))).toBe(2)
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/put-item-return-consumed-capacity-indexes-on-table-with-no-secondary-indexes
  it('INDEXES on a table with no secondary index reports the Table arm and no index maps', async () => {
    const res = await ddb.send(new PutItemCommand({
      TableName: hashTableDef.name,
      Item: sizedItem(freshPk(), 2049),
      ReturnConsumedCapacity: 'INDEXES',
    }))
    const cc = res.ConsumedCapacity!
    expect(cc.TableName).toBe(hashTableDef.name)
    expect(cc.CapacityUnits).toBe(3)
    expect(cc.Table).toEqual({ CapacityUnits: 3 })
    expect(cc.GlobalSecondaryIndexes).toBeUndefined()
    expect(cc.LocalSecondaryIndexes).toBeUndefined()
  })
})
