import {
  BatchWriteItemCommand,
  DescribeTableCommand,
  type AttributeValue,
  type ItemCollectionMetrics,
  type WriteRequest,
} from '@aws-sdk/client-dynamodb'
import { ddb } from '../../../src/client.js'
import { cleanupItems, compositeIndexedTableDef, declareTables, hashTableDef } from '../../../src/helpers.js'

declareTables(compositeIndexedTableDef, hashTableDef)

// BatchWriteItem keys its ItemCollectionMetrics map by table, and a table the
// request named by ARN is keyed by that ARN, as it is in ConsumedCapacity. The
// entries under it are the same ones the bare name gets. This sits in a file
// of its own because the table needs a local secondary index, and the shared
// table that has one carries both index kinds.
// Captured in eu-west-2 and us-west-2, 2026-11-30.
describe('Table ARN as TableName - batch ItemCollectionMetrics', { tags: ['batch', 'data-plane', 'gsi', 'lsi'] }, () => {
  type Item = Record<string, AttributeValue>

  const INDEXED = compositeIndexedTableDef.name
  const HASH = hashTableDef.name
  const indexedKeys: Item[] = []
  const hashKeys: Item[] = []

  const put = (pk: string, sk: string): WriteRequest => {
    indexedKeys.push({ pk: { S: pk }, sk: { S: sk } })
    return { PutRequest: { Item: { pk: { S: pk }, sk: { S: sk }, lsi1sk: { S: 'l' } } } }
  }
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

  /** The ARN DescribeTable reports for a table addressed by name. */
  async function arnOf(TableName: string): Promise<string> {
    const arn = (await ddb.send(new DescribeTableCommand({ TableName }))).Table?.TableArn
    if (!arn) throw new Error(`DescribeTable returned no TableArn for ${TableName}`)
    return arn
  }

  afterAll(async () => {
    await cleanupItems(INDEXED, indexedKeys)
    await cleanupItems(HASH, hashKeys)
  })

  it('keys the map by the ARN when the request named the table by ARN', async () => {
    const arn = await arnOf(INDEXED)

    // Two of the three writes share a partition key, and so an item collection.
    const res = await ddb.send(
      new BatchWriteItemCommand({
        RequestItems: { [arn]: [put('arn-icm-a', '1'), put('arn-icm-a', '2'), put('arn-icm-b', '1')] },
        ReturnItemCollectionMetrics: 'SIZE',
        ReturnConsumedCapacity: 'TOTAL',
      }),
    )

    expect(res.UnprocessedItems).toEqual({})
    // A caller looking its metrics up under the bare name would find nothing.
    expect(Object.keys(res.ItemCollectionMetrics ?? {})).toEqual([arn])
    expect(sorted(res.ItemCollectionMetrics?.[arn])).toEqual([collection('arn-icm-a'), collection('arn-icm-b')])
    expect(res.ConsumedCapacity?.map((c) => c.TableName)).toEqual([arn])
  })

  it('leaves a table without a local secondary index out of the map, whichever way each table is named', async () => {
    const indexedArn = await arnOf(INDEXED)
    const hashArn = await arnOf(HASH)

    const arnBesideName = await ddb.send(
      new BatchWriteItemCommand({
        RequestItems: { [indexedArn]: [put('arn-icm-beside', '1')], [HASH]: [hashPut('arn-icm-plain-1')] },
        ReturnItemCollectionMetrics: 'SIZE',
      }),
    )
    expect(arnBesideName.ItemCollectionMetrics).toEqual({ [indexedArn]: [collection('arn-icm-beside')] })

    const nameBesideArn = await ddb.send(
      new BatchWriteItemCommand({
        RequestItems: { [INDEXED]: [put('arn-icm-beside', '2')], [hashArn]: [hashPut('arn-icm-plain-2')] },
        ReturnItemCollectionMetrics: 'SIZE',
      }),
    )
    expect(nameBesideArn.ItemCollectionMetrics).toEqual({ [INDEXED]: [collection('arn-icm-beside')] })

    // With no such table in the request the map is empty, not missing.
    const plain = await ddb.send(
      new BatchWriteItemCommand({
        RequestItems: { [hashArn]: [hashPut('arn-icm-plain-3')] },
        ReturnItemCollectionMetrics: 'SIZE',
      }),
    )
    expect(plain.ItemCollectionMetrics).toEqual({})
  })
})
