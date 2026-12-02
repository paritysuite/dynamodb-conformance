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
  /** What creating the table and its stream threw, if it was anything but an unsupported fault. */
  let buildError: unknown
  /** What writing or finding the two records threw. Only the tests that read them fail on it. */
  let recordsError: unknown
  let tableName: string
  let streamArn: string
  /** A shard of the stream, for the refusals, which don't read records. */
  let anyShardId: string
  /** The shard that holds both records. */
  let recordShardId: string
  // ApproximateCreationDateTime of each record, epoch seconds.
  let firstCreated = 0
  let secondCreated = 0
  // The first record's SequenceNumber, a real one for its shard.
  let firstSequence = ''
  /** Local clock, epoch milliseconds, when the second PutItem returned. */
  let secondWrittenLocal = 0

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
      const shards = (await ddbStreams.send(new DescribeStreamCommand({ StreamArn: streamArn }))).StreamDescription?.Shards ?? []
      if (!shards[0]?.ShardId) throw new Error('the enabled stream lists no shards')
      anyShardId = shards[0].ShardId
    } catch (e: unknown) {
      // Same skip rule as the other streams files: only an unsupported fault
      // skips. Any other error is an answer to a request real DynamoDB accepts.
      // A hook that throws leaves its tests unrun, so the error is kept and
      // each test fails on it.
      if (isUnsupportedFault(e)) {
        supported = false
      } else {
        buildError = e
      }
      return
    }
    try {
      await ddb.send(new PutItemCommand({ TableName: tableName, Item: { pk: { S: 'r' }, v: { S: 'first' } } }))
      await sleep(WRITE_GAP_MS)
      await ddb.send(new PutItemCommand({ TableName: tableName, Item: { pk: { S: 'r' }, v: { S: 'second' } } }))
      secondWrittenLocal = Date.now()
      // A new table's stream can have several shards. Both records share a key,
      // so find the shard that holds them.
      let records: _Record[] = []
      for (let attempt = 0; attempt < 30 && !recordShardId; attempt++) {
        const shards = (await ddbStreams.send(new DescribeStreamCommand({ StreamArn: streamArn }))).StreamDescription?.Shards ?? []
        for (const shard of shards) {
          const it = await ddbStreams.send(new GetShardIteratorCommand({ StreamArn: streamArn, ShardId: shard.ShardId!, ShardIteratorType: 'TRIM_HORIZON' }))
          const res = await ddbStreams.send(new GetRecordsCommand({ ShardIterator: it.ShardIterator! }))
          if ((res.Records ?? []).length >= 2) {
            recordShardId = shard.ShardId!
            records = res.Records!
          }
        }
        if (!recordShardId) await sleep(1000)
      }
      if (!recordShardId) throw new Error('the two stream records never appeared in one shard')
      const record = (v: string) => {
        const found = records.find((r) => r.dynamodb?.NewImage?.v?.S === v)
        if (!found) throw new Error(`no stream record for the ${v} write`)
        return found.dynamodb!
      }
      firstCreated = record('first').ApproximateCreationDateTime!.getTime() / 1000
      secondCreated = record('second').ApproximateCreationDateTime!.getTime() / 1000
      firstSequence = record('first').SequenceNumber!
    } catch (e: unknown) {
      recordsError = e
    }
  }, 180_000)

  afterAll(async () => {
    if (tableName) await deleteTable(tableName).catch(() => {})
  })

  beforeEach(({ skip }) => {
    if (!supported) skip()
    if (buildError) throw buildError
  })

  /** For the tests that read the two records: fails the test if they were never found. */
  const needRecords = () => {
    if (recordsError) throw recordsError
  }

  // A time well before any stream here, for the refusals that only need a number.
  const PAST = 1_700_000_000

  /** GetShardIterator with exactly this body, on the given shard. */
  const iterator = (body: Record<string, unknown>, shardId = anyShardId) =>
    ddbStreams.send(withBody(
      new GetShardIteratorCommand({ StreamArn: streamArn, ShardId: shardId, ShardIteratorType: 'TRIM_HORIZON' }),
      { StreamArn: streamArn, ShardId: shardId, ...body },
    ))

  /** The `v` of each record one GetRecords call returns from an AT_TIMESTAMP iterator on the records' shard, and whether it gave a next iterator. */
  async function readAt(timestamp: number): Promise<{ values: string[]; next: boolean }> {
    const it = await iterator({ ShardIteratorType: 'AT_TIMESTAMP', Timestamp: timestamp }, recordShardId)
    const res = await ddbStreams.send(new GetRecordsCommand({ ShardIterator: it.ShardIterator! }))
    return {
      values: (res.Records ?? []).map((r) => r.dynamodb!.NewImage!.v!.S!),
      next: Boolean(res.NextShardIterator),
    }
  }

  /** The error GetShardIterator answers with this body. Streams errors aren't DynamoDBServiceException, so it is caught by hand. */
  async function refusal(body: Record<string, unknown>, shardId = anyShardId): Promise<{ name?: string; message?: string }> {
    let thrown: any
    try {
      await iterator(body, shardId)
    } catch (e) {
      thrown = e
    }
    if (thrown && indeterminateFrom(thrown)) throw thrown
    return { name: thrown?.name, message: thrown?.message }
  }

  it('starts at the oldest record for a time before the stream existed', async () => {
    needRecords()
    expect(await readAt(1)).toEqual({ values: ['first', 'second'], next: true })
  })

  it('starts at the first record written at or after the time', async () => {
    needRecords()
    expect((await readAt(firstCreated + 1)).values).toEqual(['second'])
  })

  it('returns no records, and a next iterator, for a past time after the last record', async () => {
    needRecords()
    // Only a guard against sending a time the service still sees as the
    // future: it waits on the local clock alone, about 3.5 s after the second
    // write returned, and never longer than 5 s.
    const wait = Math.min(secondWrittenLocal + 3500 - Date.now(), 5000)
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
      expect(await refusal({ ShardIteratorType: type, Timestamp: PAST })).toEqual({
        name: 'ValidationException',
        message: 'One or more parameter values were invalid: Timestamp should not be passed for this iterator type',
      })
    }
  })

  it('refuses a SequenceNumber with AT_TIMESTAMP', async () => {
    needRecords()
    expect(await refusal({ ShardIteratorType: 'AT_TIMESTAMP', Timestamp: firstCreated, SequenceNumber: firstSequence }, recordShardId)).toEqual({
      name: 'ValidationException',
      message: 'One or more parameter values were invalid: SequenceNumber should not be passed for this iterator type',
    })
  })

  it('refuses a Timestamp sent as a string', async () => {
    expect(await refusal({ ShardIteratorType: 'AT_TIMESTAMP', Timestamp: String(PAST) })).toEqual({
      name: 'SerializationException',
      message: 'STRING_VALUE cannot be converted to Date',
    })
  })
})
