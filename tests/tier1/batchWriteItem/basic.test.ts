import {
  BatchGetItemCommand,
  BatchWriteItemCommand,
  GetItemCommand,
  PutItemCommand,
} from '@aws-sdk/client-dynamodb'
import { ddb } from '../../../src/client.js'
import { declareTables, hashTableDef, hashNTableDef, compositeTableDef, cleanupItems } from '../../../src/helpers.js'

declareTables(hashTableDef, hashNTableDef, compositeTableDef)

describe('BatchWriteItem — basic', { tags: ['batch', 'data-plane'] }, () => {
  afterAll(async () => {
    const keys = Array.from({ length: 10 }, (_, i) => ({ pk: { S: `bw-${i}` } }))
    await cleanupItems(hashTableDef.name, keys)
  })

  it('writes multiple items in a single batch', async () => {
    const items = Array.from({ length: 5 }, (_, i) => ({
      PutRequest: {
        Item: { pk: { S: `bw-${i}` }, val: { N: String(i) } },
      },
    }))

    const result = await ddb.send(
      new BatchWriteItemCommand({
        RequestItems: { [hashTableDef.name]: items },
      }),
    )

    // All items should be processed
    const unprocessed = result.UnprocessedItems?.[hashTableDef.name]
    expect(unprocessed ?? []).toHaveLength(0)

    // Verify items exist
    for (let i = 0; i < 5; i++) {
      const get = await ddb.send(
        new GetItemCommand({
          TableName: hashTableDef.name,
          Key: { pk: { S: `bw-${i}` } },
          ConsistentRead: true,
        }),
      )
      expect(get.Item).toBeDefined()
      expect(get.Item!.val.N).toBe(String(i))
    }
  })

  it('deletes multiple items in a single batch', async () => {
    // First put some items
    await Promise.all(
      Array.from({ length: 3 }, (_, i) =>
        ddb.send(
          new PutItemCommand({
            TableName: hashTableDef.name,
            Item: { pk: { S: `bw-del-${i}` }, val: { S: 'to-delete' } },
          }),
        ),
      ),
    )

    const deletes = Array.from({ length: 3 }, (_, i) => ({
      DeleteRequest: { Key: { pk: { S: `bw-del-${i}` } } },
    }))

    await ddb.send(
      new BatchWriteItemCommand({
        RequestItems: { [hashTableDef.name]: deletes },
      }),
    )

    // Verify items are gone
    for (let i = 0; i < 3; i++) {
      const get = await ddb.send(
        new GetItemCommand({
          TableName: hashTableDef.name,
          Key: { pk: { S: `bw-del-${i}` } },
          ConsistentRead: true,
        }),
      )
      expect(get.Item).toBeUndefined()
    }
  })

  it('supports mixed puts and deletes in one batch', async () => {
    await ddb.send(
      new PutItemCommand({
        TableName: hashTableDef.name,
        Item: { pk: { S: 'bw-mix-del' }, val: { S: 'delete-me' } },
      }),
    )

    await ddb.send(
      new BatchWriteItemCommand({
        RequestItems: {
          [hashTableDef.name]: [
            {
              PutRequest: {
                Item: { pk: { S: 'bw-mix-put' }, val: { S: 'new' } },
              },
            },
            { DeleteRequest: { Key: { pk: { S: 'bw-mix-del' } } } },
          ],
        },
      }),
    )

    const putResult = await ddb.send(
      new GetItemCommand({
        TableName: hashTableDef.name,
        Key: { pk: { S: 'bw-mix-put' } },
        ConsistentRead: true,
      }),
    )
    expect(putResult.Item).toBeDefined()

    const delResult = await ddb.send(
      new GetItemCommand({
        TableName: hashTableDef.name,
        Key: { pk: { S: 'bw-mix-del' } },
        ConsistentRead: true,
      }),
    )
    expect(delResult.Item).toBeUndefined()

    await cleanupItems(hashTableDef.name, [{ pk: { S: 'bw-mix-put' } }])
  })

  it('writes an item whose string set carries an empty member', async () => {
    // Empty string values are allowed within a set, and the batch write path
    // validates the item on the way in just as PutItem does.
    const result = await ddb.send(
      new BatchWriteItemCommand({
        RequestItems: {
          [hashTableDef.name]: [
            {
              PutRequest: {
                Item: { pk: { S: 'bw-ss-empty-member' }, attr: { SS: [''] } },
              },
            },
          ],
        },
      }),
    )
    expect(result.UnprocessedItems).toEqual({})

    const get = await ddb.send(
      new GetItemCommand({
        TableName: hashTableDef.name,
        Key: { pk: { S: 'bw-ss-empty-member' } },
        ConsistentRead: true,
      }),
    )
    expect(get.Item!.attr.SS).toEqual([''])

    await cleanupItems(hashTableDef.name, [{ pk: { S: 'bw-ss-empty-member' } }])
  })
})

describe('BatchWriteItem — multiple tables', { tags: ['batch', 'data-plane'] }, () => {
  const hashKeys = [
    { pk: { S: 'bw-multi-h1' } },
    { pk: { S: 'bw-multi-h2' } },
  ]
  const compositeKeys = [
    { pk: { S: 'bw-multi-c1' }, sk: { S: 'a' } },
    { pk: { S: 'bw-multi-c2' }, sk: { S: 'b' } },
  ]

  afterAll(async () => {
    await cleanupItems(hashTableDef.name, hashKeys)
    await cleanupItems(compositeTableDef.name, compositeKeys)
  })

  it('writes items to multiple tables in one batch', async () => {
    const result = await ddb.send(
      new BatchWriteItemCommand({
        RequestItems: {
          [hashTableDef.name]: [
            { PutRequest: { Item: { pk: { S: 'bw-multi-h1' }, val: { S: 'h1' } } } },
            { PutRequest: { Item: { pk: { S: 'bw-multi-h2' }, val: { S: 'h2' } } } },
          ],
          [compositeTableDef.name]: [
            { PutRequest: { Item: { pk: { S: 'bw-multi-c1' }, sk: { S: 'a' }, val: { S: 'c1' } } } },
            { PutRequest: { Item: { pk: { S: 'bw-multi-c2' }, sk: { S: 'b' }, val: { S: 'c2' } } } },
          ],
        },
      }),
    )

    const unprocessedHash = result.UnprocessedItems?.[hashTableDef.name]
    expect(unprocessedHash ?? []).toHaveLength(0)
    const unprocessedComposite = result.UnprocessedItems?.[compositeTableDef.name]
    expect(unprocessedComposite ?? []).toHaveLength(0)

    // Verify items in hashTableDef
    for (const key of hashKeys) {
      const get = await ddb.send(
        new GetItemCommand({
          TableName: hashTableDef.name,
          Key: key,
          ConsistentRead: true,
        }),
      )
      expect(get.Item).toBeDefined()
    }

    // Verify items in compositeTableDef
    for (const key of compositeKeys) {
      const get = await ddb.send(
        new GetItemCommand({
          TableName: compositeTableDef.name,
          Key: key,
          ConsistentRead: true,
        }),
      )
      expect(get.Item).toBeDefined()
    }
  })

  it('deletes items from multiple tables in one batch', async () => {
    // Ensure items exist first
    await ddb.send(
      new BatchWriteItemCommand({
        RequestItems: {
          [hashTableDef.name]: [
            { PutRequest: { Item: { pk: { S: 'bw-multi-h1' }, val: { S: 'h1' } } } },
            { PutRequest: { Item: { pk: { S: 'bw-multi-h2' }, val: { S: 'h2' } } } },
          ],
          [compositeTableDef.name]: [
            { PutRequest: { Item: { pk: { S: 'bw-multi-c1' }, sk: { S: 'a' }, val: { S: 'c1' } } } },
            { PutRequest: { Item: { pk: { S: 'bw-multi-c2' }, sk: { S: 'b' }, val: { S: 'c2' } } } },
          ],
        },
      }),
    )

    // Delete from both tables
    await ddb.send(
      new BatchWriteItemCommand({
        RequestItems: {
          [hashTableDef.name]: hashKeys.map((key) => ({
            DeleteRequest: { Key: key },
          })),
          [compositeTableDef.name]: compositeKeys.map((key) => ({
            DeleteRequest: { Key: key },
          })),
        },
      }),
    )

    // Verify items gone from hashTableDef
    for (const key of hashKeys) {
      const get = await ddb.send(
        new GetItemCommand({
          TableName: hashTableDef.name,
          Key: key,
          ConsistentRead: true,
        }),
      )
      expect(get.Item).toBeUndefined()
    }

    // Verify items gone from compositeTableDef
    for (const key of compositeKeys) {
      const get = await ddb.send(
        new GetItemCommand({
          TableName: compositeTableDef.name,
          Key: key,
          ConsistentRead: true,
        }),
      )
      expect(get.Item).toBeUndefined()
    }
  })

  it('returns UnprocessedItems as an empty object on full success', async () => {
    // Real AWS always includes UnprocessedItems; on a fully-successful batch it
    // is an empty object, not omitted.
    const result = await ddb.send(
      new BatchWriteItemCommand({
        RequestItems: {
          [hashTableDef.name]: [{ PutRequest: { Item: { pk: { S: 'bw-unproc' } } } }],
        },
      }),
    )
    expect(result.UnprocessedItems).toEqual({})
    await cleanupItems(hashTableDef.name, [{ pk: { S: 'bw-unproc' } }])
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/batch-write-item-aggregate-25-item-limit-spans-every-table-in-the-call
  it('writes 25 items shared between two tables, the most one request may hold', async () => {
    // One write more, in either table, and the request is refused.
    const stringKeys = Array.from({ length: 13 }, (_, i) => ({ pk: { S: `bw-spread-ok-${i}` } }))
    const numberKeys = Array.from({ length: 12 }, (_, i) => ({ pk: { N: String(7400000 + i) } }))

    try {
      const result = await ddb.send(
        new BatchWriteItemCommand({
          RequestItems: {
            [hashTableDef.name]: stringKeys.map((Item) => ({ PutRequest: { Item } })),
            [hashNTableDef.name]: numberKeys.map((Item) => ({ PutRequest: { Item } })),
          },
        }),
      )
      expect(result.UnprocessedItems).toEqual({})

      const stored = await ddb.send(
        new BatchGetItemCommand({
          RequestItems: {
            [hashTableDef.name]: { Keys: stringKeys, ConsistentRead: true },
            [hashNTableDef.name]: { Keys: numberKeys, ConsistentRead: true },
          },
        }),
      )
      expect(stored.UnprocessedKeys).toEqual({})
      expect(stored.Responses?.[hashTableDef.name]).toHaveLength(13)
      expect(stored.Responses?.[hashNTableDef.name]).toHaveLength(12)
    } finally {
      await cleanupItems(hashTableDef.name, stringKeys)
      await cleanupItems(hashNTableDef.name, numberKeys)
    }
  })
})
