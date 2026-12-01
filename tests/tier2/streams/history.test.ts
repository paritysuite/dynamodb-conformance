import {
  CreateTableCommand,
  DescribeTableCommand,
  PutItemCommand,
  UpdateTableCommand,
  type TableDescription,
} from '@aws-sdk/client-dynamodb'
import {
  DescribeStreamCommand,
  GetRecordsCommand,
  GetShardIteratorCommand,
  ListStreamsCommand,
  type Shard,
  type _Stream,
  type StreamDescription,
  type StreamStatus,
  type _Record,
} from '@aws-sdk/client-dynamodb-streams'
import { ddb, ddbStreams } from '../../../src/client.js'
import { indeterminateFrom } from '../../../src/indeterminate.js'
import { isUnsupportedFault } from '../../../src/infra.js'
import { deleteTable, uniqueTableName, waitUntilActive } from '../../../src/helpers.js'

// UpdateTable can disable a table's stream and enable one again. Each enable
// makes a new stream under a new ARN, which differs from the last in the label
// at its end. The stream it replaces stays readable under its own ARN:
// DISABLED, every shard closed, its records still there. Nothing carries over
// into the new stream.
//
// One table serves every test. beforeAll builds its history once (a stream,
// three writes, an iterator taken on each shard, a disable, a second stream
// and one more write) and the tests only read, so a test that is run again
// finds the same records.
//
// Real DynamoDB gives a stream several shards, and a write lands on one of
// them. Every read here covers all the shards of its stream and no test
// assumes how many there are.
//
// Captured in eu-west-2 and us-west-2, 2026-11-30.

const FIRST_KEYS = ['history-first-1', 'history-first-2', 'history-first-3']
const SECOND_KEY = 'history-second-1'

/** What the earlier stream holds: one INSERT for each key written before the disable. */
const FIRST_RECORDS = FIRST_KEYS.map((pk) => `INSERT:${pk}`)
/** What the new stream holds: the one write made after it was enabled. */
const SECOND_RECORDS = [`INSERT:${SECOND_KEY}`]

const NOT_FOUND_STREAM = 'Requested resource not found: Stream does not exist'
const NOT_FOUND_SHARD = 'Requested resource not found: Shard does not exist'

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** A record as `<eventName>:<pk>`, which is enough to tell this file's writes apart. */
function summarise(record: _Record): string {
  return `${record.eventName}:${record.dynamodb?.Keys?.pk?.S}`
}

/** DescribeStream with the whole shard list, following LastEvaluatedShardId. */
async function describeStream(StreamArn: string): Promise<StreamDescription & { Shards: Shard[] }> {
  const shards: Shard[] = []
  let description: StreamDescription | undefined
  let ExclusiveStartShardId: string | undefined
  do {
    const page = await ddbStreams.send(new DescribeStreamCommand({ StreamArn, ExclusiveStartShardId }))
    description = page.StreamDescription
    shards.push(...(description?.Shards ?? []))
    ExclusiveStartShardId = description?.LastEvaluatedShardId
  } while (ExclusiveStartShardId)
  return { ...description, Shards: shards }
}

async function shardIdsOf(StreamArn: string): Promise<string[]> {
  return (await describeStream(StreamArn)).Shards.map((shard) => shard.ShardId!)
}

/** Waits for a stream to report a status. Gives up quietly, so the test that needs the status is the one that fails. */
async function waitForStreamStatus(StreamArn: string, status: StreamStatus, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if ((await describeStream(StreamArn)).StreamStatus === status) return
    await sleep(1000)
  }
}

function horizonIterator(StreamArn: string, ShardId: string) {
  return ddbStreams.send(new GetShardIteratorCommand({ StreamArn, ShardId, ShardIteratorType: 'TRIM_HORIZON' }))
}

/** A TRIM_HORIZON iterator for every shard of a stream, by ShardId. */
async function horizonIterators(StreamArn: string): Promise<Map<string, string>> {
  const iterators = new Map<string, string>()
  for (const shardId of await shardIdsOf(StreamArn)) {
    iterators.set(shardId, (await horizonIterator(StreamArn, shardId)).ShardIterator!)
  }
  return iterators
}

/**
 * horizonIterators for the fixture, on a stream that has only just reported
 * ENABLED. A ResourceNotFoundException is retried for a few seconds in case
 * the stream cannot yet hand out iterators for the shards it lists: a refusal
 * here would fail every test in the file, and none of them is about it.
 */
async function horizonIteratorsOnceReady(StreamArn: string, timeoutMs = 20_000): Promise<Map<string, string>> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      return await horizonIterators(StreamArn)
    } catch (e: unknown) {
      if ((e as { name?: string })?.name !== 'ResourceNotFoundException' || Date.now() > deadline) throw e
      await sleep(1000)
    }
  }
}

interface ShardRead {
  shardId: string
  /** Every record the shard returned, in the order it returned them. */
  records: string[]
  /** Whether a GetRecords came back without a NextShardIterator. */
  ended: boolean
}

/**
 * Reads every shard from the iterators given, one GetRecords for each shard in
 * turn, following NextShardIterator through empty pages. A shard has ended
 * once a response carries no NextShardIterator, which only a closed shard
 * does. The read stops when every shard has ended. With `until`, it also stops
 * once every one of those records has been seen and each shard has been read
 * `settleRounds` more times, which is how an open shard is read "to its end".
 * It stops at the deadline in any case, so a shard that never ends is reported
 * as not ended and cannot hold a test up.
 */
async function readShards(
  iterators: Map<string, string>,
  { until, settleRounds = 0, timeoutMs = 30_000 }: { until?: string[]; settleRounds?: number; timeoutMs?: number } = {},
): Promise<ShardRead[]> {
  const shards = [...iterators].map(([shardId, iterator]) => ({
    shardId,
    iterator: iterator as string | undefined,
    records: [] as string[],
  }))
  const deadline = Date.now() + timeoutMs
  let roundsLeft = settleRounds
  for (;;) {
    for (const shard of shards) {
      if (!shard.iterator) continue
      const page = await ddbStreams.send(new GetRecordsCommand({ ShardIterator: shard.iterator }))
      shard.records.push(...(page.Records ?? []).map(summarise))
      shard.iterator = page.NextShardIterator
    }
    if (shards.every((shard) => !shard.iterator)) break
    if (until) {
      const seen = shards.flatMap((shard) => shard.records)
      if (until.every((record) => seen.includes(record)) && roundsLeft-- <= 0) break
    }
    if (Date.now() > deadline) break
    await sleep(500)
  }
  return shards.map((shard) => ({ shardId: shard.shardId, records: shard.records, ended: !shard.iterator }))
}

/** Every stream ListStreams reports for a table, following LastEvaluatedStreamArn. */
async function listStreams(TableName: string): Promise<_Stream[]> {
  const listed: _Stream[] = []
  let ExclusiveStartStreamArn: string | undefined
  for (let page = 0; page < 10; page++) {
    const res = await ddbStreams.send(new ListStreamsCommand({ TableName, ExclusiveStartStreamArn }))
    listed.push(...(res.Streams ?? []))
    ExclusiveStartStreamArn = res.LastEvaluatedStreamArn
    if (!ExclusiveStartStreamArn) break
  }
  return listed
}

/**
 * Expects a Streams request to be refused with ResourceNotFoundException and
 * this exact message. Caught by hand: an error from the Streams client is not
 * the DynamoDBServiceException expectDynamoError needs.
 */
async function expectNotFound(fn: () => Promise<unknown>, message: string): Promise<void> {
  let accepted = false
  let thrown: unknown
  try {
    await fn()
    accepted = true
  } catch (e) {
    thrown = e
  }

  expect(accepted, 'the request was accepted').toBe(false)
  const error = thrown as { name?: string; message?: string }
  if (error?.name !== 'ResourceNotFoundException' && indeterminateFrom(thrown)) throw thrown
  expect(error?.name).toBe('ResourceNotFoundException')
  expect(error?.message).toBe(message)
}

describe('DynamoDB Streams - a stream disabled and enabled again', { tags: ['streams', 'control-plane'] }, () => {
  let supported = true
  /** What building the history threw, if it was anything but an unsupported fault. */
  let buildError: unknown
  let tableName: string
  /** The stream the table was created with, disabled by the time the tests run. */
  let firstArn: string
  /** The stream enabled after the disable. */
  let secondArn: string
  /** The first stream's shards as they were while it was enabled. */
  let firstShardIds: string[]
  /** A TRIM_HORIZON iterator on each shard of the first stream, taken while it was enabled. */
  let earlyIterators: Map<string, string>
  /** DescribeTable between the disable and the second enable. */
  let whileDisabled: TableDescription

  async function describeTable(): Promise<TableDescription> {
    return (await ddb.send(new DescribeTableCommand({ TableName: tableName }))).Table!
  }

  async function put(pk: string): Promise<void> {
    await ddb.send(new PutItemCommand({ TableName: tableName, Item: { pk: { S: pk }, data: { S: 'x' } } }))
  }

  beforeAll(async () => {
    tableName = uniqueTableName('stream_history')
    try {
      await ddb.send(new CreateTableCommand({
        TableName: tableName,
        AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
        KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
        BillingMode: 'PAY_PER_REQUEST',
        StreamSpecification: { StreamEnabled: true, StreamViewType: 'NEW_AND_OLD_IMAGES' },
      }))
      await waitUntilActive(tableName)
      firstArn = (await describeTable()).LatestStreamArn!
      await waitForStreamStatus(firstArn, 'ENABLED')

      for (const pk of FIRST_KEYS) await put(pk)
      // The writes are read back before the disable, so a test on the earlier
      // stream cannot pass by finding it empty. Nothing is asserted here: if
      // they never show, the tests that read the earlier stream fail.
      await readShards(await horizonIteratorsOnceReady(firstArn), { until: FIRST_RECORDS })
      earlyIterators = await horizonIterators(firstArn)
      firstShardIds = [...earlyIterators.keys()]

      // Each change puts the table in UPDATING for a few seconds, and a second
      // UpdateTable is refused until it is ACTIVE again.
      await ddb.send(new UpdateTableCommand({ TableName: tableName, StreamSpecification: { StreamEnabled: false } }))
      await waitUntilActive(tableName)
      await waitForStreamStatus(firstArn, 'DISABLED')
      whileDisabled = await describeTable()

      await ddb.send(new UpdateTableCommand({
        TableName: tableName,
        StreamSpecification: { StreamEnabled: true, StreamViewType: 'KEYS_ONLY' },
      }))
      await waitUntilActive(tableName)
      secondArn = (await describeTable()).LatestStreamArn!
      await waitForStreamStatus(secondArn, 'ENABLED')
      await put(SECOND_KEY)
    } catch (e: unknown) {
      // Only an unsupported fault skips, as in basic.test.ts. Any other error
      // is an answer to a request real DynamoDB accepts. A hook that throws
      // leaves its tests unrun, so the error is kept and each test fails on it.
      if (isUnsupportedFault(e)) {
        supported = false
      } else {
        buildError = e
      }
    }
  }, 180_000)

  afterAll(async () => {
    if (tableName) await deleteTable(tableName).catch(() => {})
  })

  beforeEach(({ skip }) => {
    if (!supported) skip()
    if (buildError) throw buildError
  })

  // ── The table ────────────────────────────────────────────────────────

  // ported from aws-emulator-evaluation-suite: dynamodb/re-enabling-a-stream-mints-a-new-descriptor
  it('enabling the stream again gives the table a new stream ARN', async () => {
    expect(firstArn).toBeTruthy()
    expect(secondArn).toBeTruthy()
    expect(secondArn).not.toBe(firstArn)

    const table = await describeTable()
    expect(table.LatestStreamArn).toBe(secondArn)
    expect(table.StreamSpecification).toEqual({ StreamEnabled: true, StreamViewType: 'KEYS_ONLY' })
  })

  it('a table whose stream is disabled reports no StreamSpecification and keeps the stream as LatestStreamArn', () => {
    expect(whileDisabled).toBeDefined()
    expect(whileDisabled.StreamSpecification).toBeUndefined()
    expect(whileDisabled.LatestStreamArn).toBe(firstArn)
  })

  // ── The new stream ───────────────────────────────────────────────────

  it('the new stream starts empty: it holds only what was written after it was enabled', async () => {
    // The new stream's shards are open, so they have no end to read to. Every
    // shard is read from TRIM_HORIZON until the one write made under this
    // stream shows, and then a few times more: the three writes made under
    // the earlier stream are older than that one, so they would have shown by
    // then if the new stream held them.
    const read = await readShards(await horizonIterators(secondArn), { until: SECOND_RECORDS, settleRounds: 3 })

    expect(read.flatMap((shard) => shard.records)).toEqual(SECOND_RECORDS)
  }, 60_000)

  // ── The earlier stream ───────────────────────────────────────────────

  // ported from aws-emulator-evaluation-suite: dynamodbstreams/disable-closes-shards-and-reenable-mints-new-stream
  it('the earlier stream describes as DISABLED with every shard closed', async () => {
    const stream = await describeStream(firstArn)
    expect(stream.StreamArn).toBe(firstArn)
    expect(stream.TableName).toBe(tableName)
    expect(stream.StreamStatus).toBe('DISABLED')
    // Its own view type, not the one the new stream was enabled with.
    expect(stream.StreamViewType).toBe('NEW_AND_OLD_IMAGES')

    // The shards it had while enabled, no more and no fewer.
    expect(stream.Shards.length).toBeGreaterThanOrEqual(1)
    expect(stream.Shards.map((shard) => shard.ShardId).sort()).toEqual([...firstShardIds].sort())
    // An EndingSequenceNumber is what marks a shard as closed.
    const open = stream.Shards.filter((shard) => !shard.SequenceNumberRange?.EndingSequenceNumber)
    expect(open.map((shard) => shard.ShardId)).toEqual([])
  })

  // ported from aws-emulator-evaluation-suite: dynamodbstreams/closed-shard-get-records-ends-with-a-null-next-shard-iterator
  it('the earlier stream still returns its own records, and reading each shard ends it', async () => {
    const read = await readShards(await horizonIterators(firstArn))

    expect(read.length).toBeGreaterThanOrEqual(1)
    // A closed shard ends: its last GetRecords has no NextShardIterator.
    expect(read.filter((shard) => !shard.ended).map((shard) => shard.shardId)).toEqual([])
    // Its records are the writes made under it, and not the one made since.
    expect(read.flatMap((shard) => shard.records).sort()).toEqual(FIRST_RECORDS)
  }, 60_000)

  it('an iterator taken before the disable returns its own stream\'s records and then ends', async () => {
    expect(earlyIterators.size).toBeGreaterThanOrEqual(1)
    const read = await readShards(earlyIterators)

    // The iterators were taken on open shards. Read now, they follow those
    // shards to where the disable closed them, and never reach the new stream.
    expect(read.filter((shard) => !shard.ended).map((shard) => shard.shardId)).toEqual([])
    expect(read.flatMap((shard) => shard.records).sort()).toEqual(FIRST_RECORDS)
  }, 60_000)

  // ── ListStreams ──────────────────────────────────────────────────────

  it('ListStreams with TableName lists the earlier stream and the new one', async () => {
    const listed = await listStreams(tableName)

    expect(listed.map((stream) => stream.StreamArn).sort()).toEqual([firstArn, secondArn].sort())
    for (const stream of listed) {
      expect(stream.TableName).toBe(tableName)
    }
  })

  it('ListStreams with TableName lists the newest stream first', async () => {
    const listed = await listStreams(tableName)

    expect(listed.map((stream) => stream.StreamArn)).toEqual([secondArn, firstArn])
  })

  // ── Streams and shards that are not there ────────────────────────────

  // The two operations word a missing stream differently: DescribeStream
  // names the ARN it was given and GetShardIterator does not. The answers are
  // the same whether it is the label or the table that never existed. The
  // shard asked for is a real one, of the table's enabled stream, so the
  // stream is the only thing missing.

  /** The first stream's ARN with a label no stream of this table has had. */
  function unknownLabelArn(): string {
    return `${firstArn.slice(0, firstArn.lastIndexOf('/') + 1)}2000-01-01T00:00:00.000`
  }

  it('DescribeStream refuses a stream ARN whose label the table never had', async () => {
    const arn = unknownLabelArn()

    await expectNotFound(
      () => ddbStreams.send(new DescribeStreamCommand({ StreamArn: arn })),
      `Requested resource not found: Stream: ${arn} not found`,
    )
  })

  it('GetShardIterator refuses a stream ARN whose label the table never had', async () => {
    const [shardId] = await shardIdsOf(secondArn)
    expect(shardId).toBeTruthy()

    await expectNotFound(() => horizonIterator(unknownLabelArn(), shardId), NOT_FOUND_STREAM)
  })

  // ported from aws-emulator-evaluation-suite: dynamodbstreams/nonexistent-stream-arn-rejected
  it('DescribeStream and GetShardIterator refuse a stream ARN naming a table that does not exist', async () => {
    // The enabled stream's ARN with only the table name changed.
    const absentTable = `${tableName}_absent`
    const arn = secondArn.replace(`table/${tableName}/`, `table/${absentTable}/`)
    expect(arn).not.toBe(secondArn)
    const [shardId] = await shardIdsOf(secondArn)
    expect(shardId).toBeTruthy()

    await expectNotFound(
      () => ddbStreams.send(new DescribeStreamCommand({ StreamArn: arn })),
      `Requested resource not found: Stream: ${arn} not found`,
    )
    await expectNotFound(() => horizonIterator(arn, shardId), NOT_FOUND_STREAM)

    // Neither refusal brought a stream into being for that table.
    expect(await listStreams(absentTable)).toEqual([])
  })

  it('GetShardIterator refuses a shard asked for through the other stream\'s ARN', async () => {
    const [firstShard] = await shardIdsOf(firstArn)
    const secondShardIds = await shardIdsOf(secondArn)
    const [secondShard] = secondShardIds
    expect(firstShard).toBeTruthy()
    expect(secondShard).toBeTruthy()
    // The new stream has shards of its own: none carries an id from the earlier one.
    expect(secondShardIds.filter((id) => firstShardIds.includes(id))).toEqual([])

    // Each stream hands out an iterator for its own shard, so the refusals
    // below are about the pairing and not about a stream that is not ready.
    expect((await horizonIterator(firstArn, firstShard)).ShardIterator).toBeTruthy()
    expect((await horizonIterator(secondArn, secondShard)).ShardIterator).toBeTruthy()

    await expectNotFound(() => horizonIterator(secondArn, firstShard), NOT_FOUND_SHARD)
    await expectNotFound(() => horizonIterator(firstArn, secondShard), NOT_FOUND_SHARD)
  })
})
