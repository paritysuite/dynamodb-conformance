import { ddb, ddbStreams } from '../../../src/client.js'
import { CreateTableCommand, DescribeTableCommand, PutItemCommand } from '@aws-sdk/client-dynamodb'
import { DescribeStreamCommand, GetRecordsCommand, GetShardIteratorCommand, type _Record } from '@aws-sdk/client-dynamodb-streams'
import { uniqueTableName, waitUntilActive, deleteTable, withBody } from '../../../src/helpers.js'
import { isUnsupportedFault } from '../../../src/infra.js'
import { indeterminateFrom } from '../../../src/indeterminate.js'

// GetShardIterator with ShardIteratorType AT_TIMESTAMP. Answers captured in
// eu-west-2 and us-west-2 on 2 December 2026, identical in both regions and on
// repeats.
//
// The request bodies are written out with withBody: the Timestamp member is
// newer than the SDK the suite pins, which would leave it out of the request.
// Timestamp is epoch seconds as a JSON number.
//
// Two records are written to one partition key, so they share a shard, a few
// seconds apart. The times sent are taken from the records'
// ApproximateCreationDateTime, which is the service's clock rounded down to the
// second, so a record's real write time W satisfies ACDT <= W < ACDT + 1. The
// service compares the Timestamp with W, not with the rounded value, so ACDT + 1
// of the first record falls after its write and well before the second's, and
// ACDT + 2 of the second record falls after the last write.

const WRITE_GAP_MS = 4000
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function waitForStreamEnabled(streamArn: string, timeoutMs = 30_000): Promise<void> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const res = await ddbStreams.send(new DescribeStreamCommand({ StreamArn: streamArn }))
    if (res.StreamDescription!.StreamStatus === 'ENABLED') return
    await sleep(1000)
  }
}

describe('DynamoDB Streams — GetShardIterator AT_TIMESTAMP', { tags: ['streams', 'control-plane'] }, () => {
  let supported = true
  let tableName: string
  let streamArn: string
  let shardId: string
  // ApproximateCreationDateTime of each record, epoch seconds.
  let firstCreated = 0
  let secondCreated = 0
  // The first record's SequenceNumber, a real one for this shard.
  let firstSequence = ''

  beforeAll(async () => {
    tableName = uniqueTableName('stream_at_timestamp')
    try {
      await ddb.send(new CreateTableCommand({
        TableName: tableName,
        AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
        KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
        BillingMode: 'PAY_PER_REQUEST',
        StreamSpecification: { StreamEnabled: true, StreamViewType: 'NEW_IMAGE' },
      }))
      await waitUntilActive(tableName)
      const desc = await ddb.send(new DescribeTableCommand({ TableName: tableName }))
      streamArn = desc.Table!.LatestStreamArn!
      // The first Streams call, so a target that accepts the table but has no
      // streams answers here and skips.
      await waitForStreamEnabled(streamArn)
    } catch (e: unknown) {
      // Same skip rule as the other streams files: only an unsupported fault skips.
      if (isUnsupportedFault(e)) {
        supported = false
        return
      }
      throw e
    }
    await ddb.send(new PutItemCommand({ TableName: tableName, Item: { pk: { S: 'r' }, v: { S: 'first' } } }))
    await sleep(WRITE_GAP_MS)
    await ddb.send(new PutItemCommand({ TableName: tableName, Item: { pk: { S: 'r' }, v: { S: 'second' } } }))
    // A new table's stream can have several shards. Both records share a key,
    // so find the shard that holds them.
    let records: _Record[] = []
    for (let attempt = 0; attempt < 30 && !shardId; attempt++) {
      const shards = (await ddbStreams.send(new DescribeStreamCommand({ StreamArn: streamArn }))).StreamDescription?.Shards ?? []
      for (const shard of shards) {
        const it = await ddbStreams.send(new GetShardIteratorCommand({ StreamArn: streamArn, ShardId: shard.ShardId!, ShardIteratorType: 'TRIM_HORIZON' }))
        const res = await ddbStreams.send(new GetRecordsCommand({ ShardIterator: it.ShardIterator! }))
        if ((res.Records ?? []).length >= 2) {
          shardId = shard.ShardId!
          records = res.Records!
        }
      }
      if (!shardId) await sleep(1000)
    }
    if (!shardId) throw new Error('the two stream records never appeared in one shard')
    const record = (v: string) => {
      const found = records.find((r) => r.dynamodb?.NewImage?.v?.S === v)
      if (!found) throw new Error(`no stream record for the ${v} write`)
      return found.dynamodb!
    }
    firstCreated = record('first').ApproximateCreationDateTime!.getTime() / 1000
    secondCreated = record('second').ApproximateCreationDateTime!.getTime() / 1000
    firstSequence = record('first').SequenceNumber!
  }, 180_000)

  afterAll(async () => {
    if (tableName) await deleteTable(tableName).catch(() => {})
  })

  beforeEach(({ skip }) => { if (!supported) skip() })

  /** GetShardIterator with exactly this body. */
  const iterator = (body: Record<string, unknown>) =>
    ddbStreams.send(withBody(
      new GetShardIteratorCommand({ StreamArn: streamArn, ShardId: shardId, ShardIteratorType: 'TRIM_HORIZON' }),
      { StreamArn: streamArn, ShardId: shardId, ...body },
    ))

  /** The `v` of each record one GetRecords call returns from an AT_TIMESTAMP iterator, and whether it gave a next iterator. */
  async function readAt(timestamp: number): Promise<{ values: string[]; next: boolean }> {
    const it = await iterator({ ShardIteratorType: 'AT_TIMESTAMP', Timestamp: timestamp })
    const res = await ddbStreams.send(new GetRecordsCommand({ ShardIterator: it.ShardIterator! }))
    return {
      values: (res.Records ?? []).map((r) => r.dynamodb!.NewImage!.v!.S!),
      next: Boolean(res.NextShardIterator),
    }
  }

  /** The error GetShardIterator answers with this body. Streams errors aren't DynamoDBServiceException, so it is caught by hand. */
  async function refusal(body: Record<string, unknown>): Promise<{ name?: string; message?: string }> {
    let thrown: any
    try {
      await iterator(body)
    } catch (e) {
      thrown = e
    }
    if (thrown && indeterminateFrom(thrown)) throw thrown
    return { name: thrown?.name, message: thrown?.message }
  }

  it('starts at the oldest record for a time before the stream existed', async () => {
    expect(await readAt(1)).toEqual({ values: ['first', 'second'], next: true })
  })

  it('starts at the first record written at or after the time', async () => {
    expect((await readAt(firstCreated + 1)).values).toEqual(['second'])
  })

  it('returns no records, and a next iterator, for a past time after the last record', async () => {
    // Only a guard against sending a time the service still sees as the future.
    const wait = (secondCreated + 3) * 1000 - Date.now()
    if (wait > 0) await sleep(wait)
    expect(await readAt(secondCreated + 2)).toEqual({ values: [], next: true })
  })

  it('refuses AT_TIMESTAMP without a Timestamp, or with zero', async () => {
    const message = 'One or more parameter values were invalid: Valid timestamp must be provided when the iterator type is AT_TIMESTAMP'
    expect(await refusal({ ShardIteratorType: 'AT_TIMESTAMP' })).toEqual({ name: 'ValidationException', message })
    expect(await refusal({ ShardIteratorType: 'AT_TIMESTAMP', Timestamp: 0 })).toEqual({ name: 'ValidationException', message })
  })

  it('refuses a Timestamp in the future', async () => {
    expect(await refusal({ ShardIteratorType: 'AT_TIMESTAMP', Timestamp: Date.now() / 1000 + 3600 })).toEqual({
      name: 'ValidationException',
      message: 'One or more parameter values were invalid: Timestamp parameter cannot be greater than the current timestamp',
    })
  })

  it('refuses a Timestamp with another iterator type', async () => {
    for (const type of ['TRIM_HORIZON', 'LATEST']) {
      expect(await refusal({ ShardIteratorType: type, Timestamp: firstCreated })).toEqual({
        name: 'ValidationException',
        message: 'One or more parameter values were invalid: Timestamp should not be passed for this iterator type',
      })
    }
  })

  it('refuses a SequenceNumber with AT_TIMESTAMP', async () => {
    expect(await refusal({ ShardIteratorType: 'AT_TIMESTAMP', Timestamp: firstCreated, SequenceNumber: firstSequence })).toEqual({
      name: 'ValidationException',
      message: 'One or more parameter values were invalid: SequenceNumber should not be passed for this iterator type',
    })
  })

  it('refuses a Timestamp sent as a string', async () => {
    expect(await refusal({ ShardIteratorType: 'AT_TIMESTAMP', Timestamp: String(firstCreated) })).toEqual({
      name: 'SerializationException',
      message: 'STRING_VALUE cannot be converted to Date',
    })
  })
})
