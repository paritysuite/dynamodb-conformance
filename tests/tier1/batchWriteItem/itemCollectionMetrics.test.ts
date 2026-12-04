import {
  BatchWriteItemCommand,
  type AttributeValue,
  type BatchWriteItemCommandInput,
  type BatchWriteItemCommandOutput,
  type ItemCollectionMetrics,
  type WriteRequest,
} from '@aws-sdk/client-dynamodb'
import { ddb } from '../../../src/client.js'
import { declareTables, compositeIndexedTableDef, hashTableDef, cleanupItems } from '../../../src/helpers.js'

declareTables(compositeIndexedTableDef, hashTableDef)

// BatchWriteItem reports item collection sizes as a map from each table to a
// list, with one entry for each item collection the request touched in that
// table, however many of its writes landed there. An entry holds the partition
// key alone and a two-value size estimate in gigabytes. Only a table with a
// local secondary index has item collections to report: any other table is
// left out of the map, which is then empty rather than absent.
// Captured in eu-west-2 and us-west-2, 2026-11-30.
describe('BatchWriteItem — ItemCollectionMetrics', { tags: ['batch', 'data-plane', 'gsi', 'lsi'] }, () => {
  type Item = Record<string, AttributeValue>

  const INDEXED = compositeIndexedTableDef.name
  const HASH = hashTableDef.name
  const indexedKeys: Item[] = []
  const hashKeys: Item[] = []

  const put = (pk: string, sk: string): WriteRequest => {
    indexedKeys.push({ pk: { S: pk }, sk: { S: sk } })
    return { PutRequest: { Item: { pk: { S: pk }, sk: { S: sk }, lsi1sk: { S: 'l' } } } }
  }
  const del = (pk: string, sk: string): WriteRequest => ({ DeleteRequest: { Key: { pk: { S: pk }, sk: { S: sk } } } })
  const hashPut = (pk: string): WriteRequest => {
    hashKeys.push({ pk: { S: pk } })
    return { PutRequest: { Item: { pk: { S: pk } } } }
  }

  /** The entry a small item collection gets. */
  const collection = (pk: string): ItemCollectionMetrics => ({
    ItemCollectionKey: { pk: { S: pk } },
    SizeEstimateRangeGB: [0, 1],
  })

  /** A table's entries by partition key. The list comes back in no particular order. */
  const sorted = (entries: ItemCollectionMetrics[] | undefined): ItemCollectionMetrics[] =>
    [...(entries ?? [])].sort((a, b) => (a.ItemCollectionKey?.pk?.S ?? '').localeCompare(b.ItemCollectionKey?.pk?.S ?? ''))

  async function batchWrite(
    RequestItems: BatchWriteItemCommandInput['RequestItems'],
    ReturnItemCollectionMetrics?: 'SIZE' | 'NONE',
  ): Promise<BatchWriteItemCommandOutput> {
    const res = await ddb.send(new BatchWriteItemCommand({ RequestItems, ReturnItemCollectionMetrics }))
    // The metrics only describe a batch that was written in full.
    expect(res.UnprocessedItems).toEqual({})
    return res
  }

  afterAll(async () => {
    await cleanupItems(INDEXED, indexedKeys)
    await cleanupItems(HASH, hashKeys)
  })

  it('SIZE reports one entry for each item collection written, under the table name', async () => {
    // Two of the three writes share a partition key, and so an item collection.
    const res = await batchWrite(
      { [INDEXED]: [put('icm-bw-a', '1'), put('icm-bw-a', '2'), put('icm-bw-b', '1')] },
      'SIZE',
    )

    expect(Object.keys(res.ItemCollectionMetrics ?? {})).toEqual([INDEXED])
    expect(sorted(res.ItemCollectionMetrics?.[INDEXED])).toEqual([collection('icm-bw-a'), collection('icm-bw-b')])
  })

  it('a DeleteRequest reports its item collection too, even one that removes nothing', async () => {
    await batchWrite({ [INDEXED]: [put('icm-bw-del', '1')] })

    const res = await batchWrite(
      { [INDEXED]: [del('icm-bw-del', '1'), del('icm-bw-never-written', '1')] },
      'SIZE',
    )

    expect(sorted(res.ItemCollectionMetrics?.[INDEXED])).toEqual([
      collection('icm-bw-del'),
      collection('icm-bw-never-written'),
    ])
  })

  it('reports nothing under NONE or without the parameter', async () => {
    const none = await batchWrite({ [INDEXED]: [put('icm-bw-none', '1')] }, 'NONE')
    expect(none.ItemCollectionMetrics).toBeUndefined()

    const omitted = await batchWrite({ [INDEXED]: [put('icm-bw-omitted', '1')] })
    expect(omitted.ItemCollectionMetrics).toBeUndefined()
  })

  it('leaves a table without a local secondary index out of the map', async () => {
    const both = await batchWrite(
      { [INDEXED]: [put('icm-bw-beside', '1')], [HASH]: [hashPut('icm-bw-plain-1')] },
      'SIZE',
    )
    expect(both.ItemCollectionMetrics).toEqual({ [INDEXED]: [collection('icm-bw-beside')] })

    // With no such table in the request the map is empty, not missing.
    const plain = await batchWrite({ [HASH]: [hashPut('icm-bw-plain-2')] }, 'SIZE')
    expect(plain.ItemCollectionMetrics).toEqual({})
  })
})
