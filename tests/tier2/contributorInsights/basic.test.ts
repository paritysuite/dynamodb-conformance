import {
  CreateTableCommand,
  UpdateContributorInsightsCommand,
  DescribeContributorInsightsCommand,
  ListContributorInsightsCommand,
} from '@aws-sdk/client-dynamodb'
import { ddb } from '../../../src/client.js'
import {
  uniqueTableName,
  waitUntilActive,
  deleteTable,
  expectDynamoError,
  absentTableName,
} from '../../../src/helpers.js'
import { isUnsupportedFault, skipUnlessSupported } from '../../../src/infra.js'

// CloudWatch Contributor Insights for a table. Enable/describe/list; disabling
// happens implicitly when the table is deleted in teardown.

describe('Contributor insights — enable/describe/list', { tags: ['contributor-insights', 'control-plane', 'cloud-only'] }, () => {
  const table = uniqueTableName('ci')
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
      await ddb.send(new DescribeContributorInsightsCommand({ TableName: table }))
    } catch (e) {
      if (isUnsupportedFault(e)) supported = false
      else throw e
    }
  }, 120_000)

  afterAll(async () => {
    await deleteTable(table) // deleting the table disables contributor insights
  })

  it('reports DISABLED by default', async ({ skip }) => {
    if (!supported) return skip()
    const res = await ddb.send(new DescribeContributorInsightsCommand({ TableName: table }))
    expect(res.ContributorInsightsStatus).toBe('DISABLED')
  })

  it('enabling transitions the status and lists the table', async ({ skip }) => {
    if (!supported) return skip()
    await ddb.send(
      new UpdateContributorInsightsCommand({
        TableName: table,
        ContributorInsightsAction: 'ENABLE',
      }),
    )
    const desc = await ddb.send(new DescribeContributorInsightsCommand({ TableName: table }))
    expect(['ENABLING', 'ENABLED']).toContain(desc.ContributorInsightsStatus)

    const list = await ddb.send(new ListContributorInsightsCommand({}))
    const names = (list.ContributorInsightsSummaries ?? []).map((s) => s.TableName)
    expect(names).toContain(table)
  })
})

// Contributor insights belong to a table, so every operation that names one
// checks the table exists before anything else.
describe('Contributor insights — validation', { tags: ['contributor-insights', 'control-plane', 'cloud-only', 'negative-path'] }, () => {
  const absent = absentTableName('ci_absent')
  const notFound = `Requested resource not found: Table: ${absent} not found`

  // A missing table is a rejection on an implementing target, and it reads nothing.
  skipUnlessSupported(() =>
    ddb.send(new DescribeContributorInsightsCommand({ TableName: absent })))

  // ported from aws-emulator-evaluation-suite: dynamodb/describe-contributor-insights-resource-not-found-rejected
  it('DescribeContributorInsights on a table that does not exist throws ResourceNotFoundException', async () => {
    await expectDynamoError(
      () => ddb.send(new DescribeContributorInsightsCommand({ TableName: absent })),
      'ResourceNotFoundException',
      notFound,
    )
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/contributor-insights-not-found
  it('UpdateContributorInsights ENABLE on a table that does not exist throws ResourceNotFoundException', async () => {
    await expectDynamoError(
      () =>
        ddb.send(
          new UpdateContributorInsightsCommand({ TableName: absent, ContributorInsightsAction: 'ENABLE' }),
        ),
      'ResourceNotFoundException',
      notFound,
    )
  })

  it('UpdateContributorInsights DISABLE on a table that does not exist throws ResourceNotFoundException', async () => {
    await expectDynamoError(
      () =>
        ddb.send(
          new UpdateContributorInsightsCommand({ TableName: absent, ContributorInsightsAction: 'DISABLE' }),
        ),
      'ResourceNotFoundException',
      notFound,
    )
  })

  it('ListContributorInsights for a table that does not exist throws ResourceNotFoundException', async () => {
    await expectDynamoError(
      () => ddb.send(new ListContributorInsightsCommand({ TableName: absent })),
      'ResourceNotFoundException',
      notFound,
    )
  })
})
