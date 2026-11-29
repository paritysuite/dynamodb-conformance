import {
  CreateTableCommand,
  DescribeTableCommand,
  EnableKinesisStreamingDestinationCommand,
  DisableKinesisStreamingDestinationCommand,
  UpdateKinesisStreamingDestinationCommand,
  DescribeKinesisStreamingDestinationCommand,
} from '@aws-sdk/client-dynamodb'
import { ddb } from '../../../src/client.js'
import {
  uniqueTableName,
  waitUntilActive,
  deleteTable,
  expectDynamoError,
  absentTableName,
} from '../../../src/helpers.js'
import { isUnsupportedFault, skipUnlessSupported, withKinesisStream } from '../../../src/infra.js'

// Kinesis streaming destination against a real provisioned stream. Enabling is
// asynchronous and ENABLING -> ACTIVE takes minutes, so assert the destination
// is registered against the stream rather than waiting for ACTIVE. The stream
// is torn down by the harness and the destination by deleting the table.

describe('Kinesis streaming destination', { tags: ['kinesis', 'control-plane', 'cloud-only', 'slow'] }, () => {
  const table = uniqueTableName('kds')
  let supported = true

  beforeAll(async () => {
    await ddb.send(
      new CreateTableCommand({
        TableName: table,
        AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
        KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
        BillingMode: 'PAY_PER_REQUEST',
      }),
    )
    await waitUntilActive(table)
    try {
      await ddb.send(new DescribeKinesisStreamingDestinationCommand({ TableName: table }))
    } catch (e) {
      if (isUnsupportedFault(e)) supported = false
      else throw e
    }
  }, 120_000)

  afterAll(async () => {
    await deleteTable(table) // removes any streaming destination with it
  })

  it('enables a streaming destination and reports it via Describe', async ({ skip }) => {
    if (!supported) return skip()
    await withKinesisStream(async (streamArn) => {
      const enabled = await ddb.send(
        new EnableKinesisStreamingDestinationCommand({ TableName: table, StreamArn: streamArn }),
      )
      expect(enabled.StreamArn).toBe(streamArn)
      expect(['ENABLING', 'ACTIVE']).toContain(enabled.DestinationStatus)

      const desc = await ddb.send(
        new DescribeKinesisStreamingDestinationCommand({ TableName: table }),
      )
      const dest = (desc.KinesisDataStreamDestinations ?? []).find(
        (d) => d.StreamArn === streamArn,
      )
      expect(dest).toBeDefined()
      expect(['ENABLING', 'ACTIVE']).toContain(dest!.DestinationStatus)
    })
  }, 240_000)

  // ported from aws-emulator-evaluation-suite: dynamodb/autoscaling-and-kinesis-destination-defaults
  it('a table with no streaming destination reports an empty list', async ({ skip }) => {
    if (!supported) return skip()
    const fresh = uniqueTableName('kds_fresh')
    await ddb.send(
      new CreateTableCommand({
        TableName: fresh,
        AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
        KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
        BillingMode: 'PAY_PER_REQUEST',
      }),
    )
    try {
      await waitUntilActive(fresh)
      const desc = await ddb.send(new DescribeKinesisStreamingDestinationCommand({ TableName: fresh }))
      expect(desc.TableName).toBe(fresh)
      expect(desc.KinesisDataStreamDestinations).toEqual([])
    } finally {
      await deleteTable(fresh)
    }
  }, 120_000)

  // A destination is ENABLING while DynamoDB sets it up, and a second Enable
  // is only taken from DISABLED or ENABLE_FAILED.
  it('enabling a destination again before the first Enable has settled throws ValidationException', async ({ skip }) => {
    if (!supported) return skip()
    const own = uniqueTableName('kds_twice')
    await ddb.send(
      new CreateTableCommand({
        TableName: own,
        AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
        KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
        BillingMode: 'PAY_PER_REQUEST',
      }),
    )
    try {
      await waitUntilActive(own)
      await withKinesisStream(async (streamArn) => {
        await ddb.send(
          new EnableKinesisStreamingDestinationCommand({ TableName: own, StreamArn: streamArn }),
        )
        await expectDynamoError(
          () =>
            ddb.send(new EnableKinesisStreamingDestinationCommand({ TableName: own, StreamArn: streamArn })),
          'ValidationException',
          'Table is not in a valid state to enable Kinesis Streaming Destination: ' +
            'EnableKinesisStreamingDestination must be DISABLED or ENABLE_FAILED to perform ENABLE operation.',
        )
      })
    } finally {
      await deleteTable(own)
    }
  }, 240_000)
})

// None of these reaches Kinesis: the table is looked up first, then the
// destination, and neither exists. The stream ARN is well formed, in the
// caller's own account and region, and names a stream that was never created.
describe('Kinesis streaming destination — validation', { tags: ['kinesis', 'control-plane', 'cloud-only', 'negative-path'] }, () => {
  const absent = absentTableName('kds_absent')
  const table = uniqueTableName('kds_val')
  const tableNotFound = `Requested resource not found: Table: ${absent} not found`
  let streamArn = ''

  // A missing table is a rejection on an implementing target, and it reads nothing.
  skipUnlessSupported(() =>
    ddb.send(new DescribeKinesisStreamingDestinationCommand({ TableName: absent })))

  beforeAll(async () => {
    await ddb.send(
      new CreateTableCommand({
        TableName: table,
        AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
        KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
        BillingMode: 'PAY_PER_REQUEST',
      }),
    )
    await waitUntilActive(table)
    const arn = (await ddb.send(new DescribeTableCommand({ TableName: table }))).Table!.TableArn!
    const [, partition, , region, account] = arn.split(':')
    streamArn = `arn:${partition}:kinesis:${region}:${account}:stream/conformance-stream-never-created`
  }, 120_000)

  afterAll(async () => {
    await deleteTable(table)
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/kinesis-destination-not-found
  it('DescribeKinesisStreamingDestination on a table that does not exist throws ResourceNotFoundException', async () => {
    await expectDynamoError(
      () => ddb.send(new DescribeKinesisStreamingDestinationCommand({ TableName: absent })),
      'ResourceNotFoundException',
      tableNotFound,
    )
  })

  it('EnableKinesisStreamingDestination on a table that does not exist throws ResourceNotFoundException', async () => {
    await expectDynamoError(
      () =>
        ddb.send(new EnableKinesisStreamingDestinationCommand({ TableName: absent, StreamArn: streamArn })),
      'ResourceNotFoundException',
      tableNotFound,
    )
  })

  it('DisableKinesisStreamingDestination on a table that does not exist throws ResourceNotFoundException', async () => {
    await expectDynamoError(
      () =>
        ddb.send(new DisableKinesisStreamingDestinationCommand({ TableName: absent, StreamArn: streamArn })),
      'ResourceNotFoundException',
      tableNotFound,
    )
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/disable-kinesis-never-enabled
  it('disabling a destination that was never enabled throws ValidationException and adds no destination', async () => {
    await expectDynamoError(
      () =>
        ddb.send(new DisableKinesisStreamingDestinationCommand({ TableName: table, StreamArn: streamArn })),
      'ValidationException',
      'Table is not in a valid state to enable Kinesis Streaming Destination: ' +
        'KinesisStreamingDestination must be ACTIVE to perform DISABLE operation.',
    )
    const desc = await ddb.send(new DescribeKinesisStreamingDestinationCommand({ TableName: table }))
    expect(desc.KinesisDataStreamDestinations).toEqual([])
  })

  it('updating a destination that was never enabled throws ValidationException', async () => {
    await expectDynamoError(
      () =>
        ddb.send(
          new UpdateKinesisStreamingDestinationCommand({
            TableName: table,
            StreamArn: streamArn,
            UpdateKinesisStreamingConfiguration: { ApproximateCreationDateTimePrecision: 'MICROSECOND' },
          }),
        ),
      'ValidationException',
      'Table is not in a valid state to enable Kinesis Streaming Destination: ' +
        `No streaming destination with streamArn: ${streamArn} found for table with tableName: ${table}`,
    )
  })
})
