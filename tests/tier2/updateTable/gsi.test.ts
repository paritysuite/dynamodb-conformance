import {
  CreateTableCommand,
  DeleteTableCommand,
  UpdateTableCommand,
  DescribeTableCommand,
  PutItemCommand,
  UpdateItemCommand,
  DeleteItemCommand,
  DynamoDBServiceException,
  QueryCommand,
  ScanCommand,
  GetItemCommand,
  type AttributeDefinition,
  type AttributeValue,
  type CreateGlobalSecondaryIndexAction,
  type QueryCommandInput,
  type TableDescription,
} from '@aws-sdk/client-dynamodb'
import { ddb } from '../../../src/client.js'
import {
  uniqueTableName,
  waitUntilActive,
  deleteTable,
  expectDynamoError,
  waitForGsiConsistency,
} from '../../../src/helpers.js'
import { indeterminateFrom } from '../../../src/indeterminate.js'
import { region } from '../../../src/aws-config.js'
import { ceilingsFor, indexTestTimeoutMs } from '../../../src/regions.js'

// GSI backfills on real AWS usually land in 5-15 minutes even on empty
// tables, but have been observed taking 25+ (eu-west-2, 2026-07-12), so the
// wait for an added index is 40 minutes there. On an emulator it is 2
// minutes (see indexBackfillMs in src/regions.ts). The waits and test
// timeouts in this file are deliberately generous ceilings, not expected
// durations - an ACTIVE index returns immediately. Each test timeout is
// longer than the waits inside the test put together, so an expired wait is
// reported as the typed table-active-timeout rather than as a vitest timeout.
const CEILINGS = ceilingsFor(region)
const INDEX_WAIT_MS = CEILINGS.indexBackfillMs
const INDEX_TEST_TIMEOUT_MS = indexTestTimeoutMs(CEILINGS)
// For a test that creates a table and adds no index: the table-creation wait
// plus a minute, which the 30-second default does not cover.
const TABLE_TEST_TIMEOUT_MS = indexTestTimeoutMs(CEILINGS, { indexWaits: 0 })
// A test on the shared index build waits for the table, for the build, and then
// for the index to settle after up to three writes of its own.
const BUILD_TEST_TIMEOUT_MS = indexTestTimeoutMs(CEILINGS, { otherWaitsMs: 3 * CEILINGS.gsiConsistencyMs + 10_000 })

/** Create a base table with pk (S) + sk (S) for GSI lifecycle tests */
async function createBaseTable(name: string): Promise<void> {
  await ddb.send(
    new CreateTableCommand({
      TableName: name,
      AttributeDefinitions: [
        { AttributeName: 'pk', AttributeType: 'S' },
        { AttributeName: 'sk', AttributeType: 'S' },
      ],
      KeySchema: [
        { AttributeName: 'pk', KeyType: 'HASH' },
        { AttributeName: 'sk', KeyType: 'RANGE' },
      ],
      BillingMode: 'PAY_PER_REQUEST',
    }),
  )
  await waitUntilActive(name)
}

/** Create a base table that already has a GSI (for remove/validation tests) */
async function createTableWithGsi(name: string): Promise<void> {
  await ddb.send(
    new CreateTableCommand({
      TableName: name,
      AttributeDefinitions: [
        { AttributeName: 'pk', AttributeType: 'S' },
        { AttributeName: 'sk', AttributeType: 'S' },
        { AttributeName: 'gsiPk', AttributeType: 'S' },
      ],
      KeySchema: [
        { AttributeName: 'pk', KeyType: 'HASH' },
        { AttributeName: 'sk', KeyType: 'RANGE' },
      ],
      GlobalSecondaryIndexes: [
        {
          IndexName: 'existingGsi',
          KeySchema: [{ AttributeName: 'gsiPk', KeyType: 'HASH' }],
          Projection: { ProjectionType: 'ALL' },
        },
      ],
      BillingMode: 'PAY_PER_REQUEST',
    }),
  )
  await waitUntilActive(name)
}

/**
 * Create a table whose GSI shares pk with the table key and which also carries
 * an LSI. Deleting that GSI then discriminates a correct union-recompute of
 * AttributeDefinitions from the two obvious wrong implementations: a naive
 * subtractor drops pk (still used by the table key), and a tableKeys ∪ gsiKeys
 * recompute drops lsiSk (still used by the LSI).
 */
async function createTableWithLsiAndSharedKeyGsi(name: string): Promise<void> {
  await ddb.send(
    new CreateTableCommand({
      TableName: name,
      AttributeDefinitions: [
        { AttributeName: 'pk', AttributeType: 'S' },
        { AttributeName: 'sk', AttributeType: 'S' },
        { AttributeName: 'lsiSk', AttributeType: 'N' },
        { AttributeName: 'gsiSk', AttributeType: 'S' },
      ],
      KeySchema: [
        { AttributeName: 'pk', KeyType: 'HASH' },
        { AttributeName: 'sk', KeyType: 'RANGE' },
      ],
      LocalSecondaryIndexes: [
        {
          IndexName: 'lsi1',
          KeySchema: [
            { AttributeName: 'pk', KeyType: 'HASH' },
            { AttributeName: 'lsiSk', KeyType: 'RANGE' },
          ],
          Projection: { ProjectionType: 'ALL' },
        },
      ],
      GlobalSecondaryIndexes: [
        {
          IndexName: 'existingGsi',
          KeySchema: [
            { AttributeName: 'pk', KeyType: 'HASH' },
            { AttributeName: 'gsiSk', KeyType: 'RANGE' },
          ],
          Projection: { ProjectionType: 'ALL' },
        },
      ],
      BillingMode: 'PAY_PER_REQUEST',
    }),
  )
  await waitUntilActive(name)
}

/** AttributeDefinitions sorted by name: assertions compare the full set, not the order */
function sortedAttrDefs(table: TableDescription): AttributeDefinition[] {
  return [...(table.AttributeDefinitions ?? [])].sort((a, b) =>
    a.AttributeName!.localeCompare(b.AttributeName!),
  )
}

describe('UpdateTable — add GSI', { tags: ['update-table', 'control-plane', 'slow', 'gsi'] }, () => {
  const tablesToCleanup: string[] = []

  afterAll(async () => {
    await Promise.all(tablesToCleanup.map(deleteTable))
  })

  it('adds a hash-only GSI to an existing table', { timeout: INDEX_TEST_TIMEOUT_MS }, async () => {
    const name = uniqueTableName('ut_gsi_add_hash')
    tablesToCleanup.push(name)
    await createBaseTable(name)

    await ddb.send(
      new UpdateTableCommand({
        TableName: name,
        AttributeDefinitions: [
          { AttributeName: 'gsiPk', AttributeType: 'S' },
        ],
        GlobalSecondaryIndexUpdates: [
          {
            Create: {
              IndexName: 'gsi1',
              KeySchema: [{ AttributeName: 'gsiPk', KeyType: 'HASH' }],
              Projection: { ProjectionType: 'ALL' },
            },
          },
        ],
      }),
    )

    await waitUntilActive(name, INDEX_WAIT_MS)

    const desc = await ddb.send(new DescribeTableCommand({ TableName: name }))
    const gsis = desc.Table!.GlobalSecondaryIndexes!
    expect(gsis).toHaveLength(1)
    expect(gsis[0].IndexName).toBe('gsi1')
    expect(gsis[0].IndexStatus).toBe('ACTIVE')
    expect(gsis[0].KeySchema).toEqual([
      { AttributeName: 'gsiPk', KeyType: 'HASH' },
    ])
    expect(gsis[0].Projection?.ProjectionType).toBe('ALL')
  })

  it('adds a composite GSI (hash + range) to an existing table', { timeout: INDEX_TEST_TIMEOUT_MS }, async () => {
    const name = uniqueTableName('ut_gsi_add_comp')
    tablesToCleanup.push(name)
    await createBaseTable(name)

    await ddb.send(
      new UpdateTableCommand({
        TableName: name,
        AttributeDefinitions: [
          { AttributeName: 'gsiPk', AttributeType: 'S' },
          { AttributeName: 'gsiSk', AttributeType: 'N' },
        ],
        GlobalSecondaryIndexUpdates: [
          {
            Create: {
              IndexName: 'gsiComposite',
              KeySchema: [
                { AttributeName: 'gsiPk', KeyType: 'HASH' },
                { AttributeName: 'gsiSk', KeyType: 'RANGE' },
              ],
              Projection: { ProjectionType: 'ALL' },
            },
          },
        ],
      }),
    )

    await waitUntilActive(name, INDEX_WAIT_MS)

    const desc = await ddb.send(new DescribeTableCommand({ TableName: name }))
    const gsis = desc.Table!.GlobalSecondaryIndexes!
    expect(gsis).toHaveLength(1)
    expect(gsis[0].IndexName).toBe('gsiComposite')
    expect(gsis[0].KeySchema).toEqual([
      { AttributeName: 'gsiPk', KeyType: 'HASH' },
      { AttributeName: 'gsiSk', KeyType: 'RANGE' },
    ])
  })

  it('adds a GSI with KEYS_ONLY projection', { timeout: INDEX_TEST_TIMEOUT_MS }, async () => {
    const name = uniqueTableName('ut_gsi_keys_only')
    tablesToCleanup.push(name)
    await createBaseTable(name)

    await ddb.send(
      new UpdateTableCommand({
        TableName: name,
        AttributeDefinitions: [
          { AttributeName: 'gsiPk', AttributeType: 'S' },
        ],
        GlobalSecondaryIndexUpdates: [
          {
            Create: {
              IndexName: 'gsiKeysOnly',
              KeySchema: [{ AttributeName: 'gsiPk', KeyType: 'HASH' }],
              Projection: { ProjectionType: 'KEYS_ONLY' },
            },
          },
        ],
      }),
    )

    await waitUntilActive(name, INDEX_WAIT_MS)

    const desc = await ddb.send(new DescribeTableCommand({ TableName: name }))
    const gsi = desc.Table!.GlobalSecondaryIndexes![0]
    expect(gsi.IndexName).toBe('gsiKeysOnly')
    expect(gsi.Projection?.ProjectionType).toBe('KEYS_ONLY')
  })

  it('adds a GSI with INCLUDE projection and NonKeyAttributes', { timeout: INDEX_TEST_TIMEOUT_MS }, async () => {
    const name = uniqueTableName('ut_gsi_include')
    tablesToCleanup.push(name)
    await createBaseTable(name)

    await ddb.send(
      new UpdateTableCommand({
        TableName: name,
        AttributeDefinitions: [
          { AttributeName: 'gsiPk', AttributeType: 'S' },
        ],
        GlobalSecondaryIndexUpdates: [
          {
            Create: {
              IndexName: 'gsiInclude',
              KeySchema: [{ AttributeName: 'gsiPk', KeyType: 'HASH' }],
              Projection: {
                ProjectionType: 'INCLUDE',
                NonKeyAttributes: ['attr1', 'attr2'],
              },
            },
          },
        ],
      }),
    )

    await waitUntilActive(name, INDEX_WAIT_MS)

    const desc = await ddb.send(new DescribeTableCommand({ TableName: name }))
    const gsi = desc.Table!.GlobalSecondaryIndexes![0]
    expect(gsi.IndexName).toBe('gsiInclude')
    expect(gsi.Projection?.ProjectionType).toBe('INCLUDE')
    expect(gsi.Projection?.NonKeyAttributes).toEqual(
      expect.arrayContaining(['attr1', 'attr2']),
    )
  })

  it('can query a newly created GSI after putting items', { timeout: indexTestTimeoutMs(CEILINGS, { otherWaitsMs: 30_000 }) }, async () => {
    const name = uniqueTableName('ut_gsi_query')
    tablesToCleanup.push(name)
    await createBaseTable(name)

    // Put items before adding the GSI
    await ddb.send(
      new PutItemCommand({
        TableName: name,
        Item: {
          pk: { S: 'item1' },
          sk: { S: 'a' },
          gsiPk: { S: 'group1' },
          data: { S: 'hello' },
        },
      }),
    )
    await ddb.send(
      new PutItemCommand({
        TableName: name,
        Item: {
          pk: { S: 'item2' },
          sk: { S: 'b' },
          gsiPk: { S: 'group1' },
          data: { S: 'world' },
        },
      }),
    )
    await ddb.send(
      new PutItemCommand({
        TableName: name,
        Item: {
          pk: { S: 'item3' },
          sk: { S: 'c' },
          gsiPk: { S: 'group2' },
          data: { S: 'other' },
        },
      }),
    )

    // Add the GSI
    await ddb.send(
      new UpdateTableCommand({
        TableName: name,
        AttributeDefinitions: [
          { AttributeName: 'gsiPk', AttributeType: 'S' },
        ],
        GlobalSecondaryIndexUpdates: [
          {
            Create: {
              IndexName: 'gsiQuery',
              KeySchema: [{ AttributeName: 'gsiPk', KeyType: 'HASH' }],
              Projection: { ProjectionType: 'ALL' },
            },
          },
        ],
      }),
    )

    await waitUntilActive(name, INDEX_WAIT_MS)

    // Wait for the GSI to backfill existing items
    await waitForGsiConsistency({
      tableName: name,
      indexName: 'gsiQuery',
      partitionKey: { name: 'gsiPk', value: { S: 'group1' } },
      expectedCount: 2,
      timeoutMs: 30_000,
    })

    // Query the GSI
    const res = await ddb.send(
      new QueryCommand({
        TableName: name,
        IndexName: 'gsiQuery',
        KeyConditionExpression: '#pk = :pk',
        ExpressionAttributeNames: { '#pk': 'gsiPk' },
        ExpressionAttributeValues: { ':pk': { S: 'group1' } },
      }),
    )

    expect(res.Count).toBe(2)
    const pks = res.Items!.map((item) => item.pk.S).sort()
    expect(pks).toEqual(['item1', 'item2'])
  })

  it('adds multiple GSIs sequentially', { timeout: indexTestTimeoutMs(CEILINGS, { indexWaits: 2 }) }, async () => {
    const name = uniqueTableName('ut_gsi_multi')
    tablesToCleanup.push(name)
    await createBaseTable(name)

    // Add first GSI
    await ddb.send(
      new UpdateTableCommand({
        TableName: name,
        AttributeDefinitions: [
          { AttributeName: 'g1', AttributeType: 'S' },
        ],
        GlobalSecondaryIndexUpdates: [
          {
            Create: {
              IndexName: 'gsi1',
              KeySchema: [{ AttributeName: 'g1', KeyType: 'HASH' }],
              Projection: { ProjectionType: 'ALL' },
            },
          },
        ],
      }),
    )

    await waitUntilActive(name, INDEX_WAIT_MS)

    // Add second GSI
    await ddb.send(
      new UpdateTableCommand({
        TableName: name,
        AttributeDefinitions: [
          { AttributeName: 'g2', AttributeType: 'N' },
        ],
        GlobalSecondaryIndexUpdates: [
          {
            Create: {
              IndexName: 'gsi2',
              KeySchema: [{ AttributeName: 'g2', KeyType: 'HASH' }],
              Projection: { ProjectionType: 'KEYS_ONLY' },
            },
          },
        ],
      }),
    )

    await waitUntilActive(name, INDEX_WAIT_MS)

    const desc = await ddb.send(new DescribeTableCommand({ TableName: name }))
    const gsis = desc.Table!.GlobalSecondaryIndexes!
    expect(gsis).toHaveLength(2)
    const names = gsis.map((g) => g.IndexName).sort()
    expect(names).toEqual(['gsi1', 'gsi2'])
    expect(gsis.every((g) => g.IndexStatus === 'ACTIVE')).toBe(true)

    // Each add above declared only its own attribute, yet the reconciled set
    // is the full union of table and index key attributes — merge, not
    // replace. Codifies observed AWS behaviour (eu-west-2, 2026-07-12); the
    // docs state only what a caller must send, not what happens to the rest.
    expect(sortedAttrDefs(desc.Table!)).toEqual([
      { AttributeName: 'g1', AttributeType: 'S' },
      { AttributeName: 'g2', AttributeType: 'N' },
      { AttributeName: 'pk', AttributeType: 'S' },
      { AttributeName: 'sk', AttributeType: 'S' },
    ])

    // A base-table write keyed only on pk/sk (GSI attributes are sparse)
    // still round-trips after the delta-fed adds.
    await ddb.send(
      new PutItemCommand({
        TableName: name,
        Item: { pk: { S: 'base' }, sk: { S: '1' } },
      }),
    )
    const got = await ddb.send(
      new GetItemCommand({
        TableName: name,
        Key: { pk: { S: 'base' }, sk: { S: '1' } },
        ConsistentRead: true,
      }),
    )
    expect(got.Item).toBeDefined()
  })

  it('accepts a conflicting redeclaration of an existing key attribute and keeps the stored type', { timeout: INDEX_TEST_TIMEOUT_MS }, async () => {
    const name = uniqueTableName('ut_gsi_redecl')
    tablesToCleanup.push(name)
    await createBaseTable(name)

    // Redeclares the table's hash key pk (stored as S) with a conflicting N
    // alongside the new index attribute. Real DynamoDB accepts the call and
    // the stored type does not move — no rejection, no overwrite. Codifies
    // observed AWS behaviour (eu-west-2, 2026-07-12) that AWS has never
    // documented; do not "fix" this to expect a ValidationException.
    const updateRes = await ddb.send(
      new UpdateTableCommand({
        TableName: name,
        AttributeDefinitions: [
          { AttributeName: 'pk', AttributeType: 'N' },
          { AttributeName: 'gsiPk', AttributeType: 'S' },
        ],
        GlobalSecondaryIndexUpdates: [
          {
            Create: {
              IndexName: 'gsiRedecl',
              KeySchema: [{ AttributeName: 'gsiPk', KeyType: 'HASH' }],
              Projection: { ProjectionType: 'KEYS_ONLY' },
            },
          },
        ],
      }),
    )

    // Reconciliation is synchronous: the response already carries the merged
    // set with pk untouched, before any backfill starts.
    expect(sortedAttrDefs(updateRes.TableDescription!)).toEqual([
      { AttributeName: 'gsiPk', AttributeType: 'S' },
      { AttributeName: 'pk', AttributeType: 'S' },
      { AttributeName: 'sk', AttributeType: 'S' },
    ])

    // The wait is cleanup enablement, not assertion staging: DeleteTable is
    // rejected with ResourceInUseException while an index is CREATING
    // (observed eu-west-2, 2026-07-12), so afterAll needs the table settled.
    await waitUntilActive(name, INDEX_WAIT_MS)

    const desc = await ddb.send(new DescribeTableCommand({ TableName: name }))
    const defs = sortedAttrDefs(desc.Table!)
    // Assert the absence of a duplicate explicitly: a target that appends
    // {pk,N} alongside {pk,S} should fail with a message naming the
    // duplication, not a generic set mismatch.
    expect(defs.filter((d) => d.AttributeName === 'pk')).toHaveLength(1)
    expect(defs).toEqual([
      { AttributeName: 'gsiPk', AttributeType: 'S' },
      { AttributeName: 'pk', AttributeType: 'S' },
      { AttributeName: 'sk', AttributeType: 'S' },
    ])

    // The key type genuinely did not move: a string-keyed write round-trips.
    await ddb.send(
      new PutItemCommand({
        TableName: name,
        Item: { pk: { S: 'redecl' }, sk: { S: '1' } },
      }),
    )
    const got = await ddb.send(
      new GetItemCommand({
        TableName: name,
        Key: { pk: { S: 'redecl' }, sk: { S: '1' } },
        ConsistentRead: true,
      }),
    )
    expect(got.Item).toBeDefined()
  })

  it('drops an unused AttributeDefinition supplied with a GSI add', { timeout: INDEX_TEST_TIMEOUT_MS }, async () => {
    const name = uniqueTableName('ut_gsi_unused')
    tablesToCleanup.push(name)
    await createBaseTable(name)

    // CreateTable rejects an AttributeDefinition no key schema uses (pinned
    // in tests/tier1/createTable/basic.test.ts); UpdateTable instead accepts
    // the call and silently drops the unused definition. The two operations
    // genuinely diverge. Codifies observed AWS behaviour (eu-west-2,
    // 2026-07-12) that AWS has never documented.
    const updateRes = await ddb.send(
      new UpdateTableCommand({
        TableName: name,
        AttributeDefinitions: [
          { AttributeName: 'g1', AttributeType: 'S' },
          { AttributeName: 'extraUnused', AttributeType: 'S' },
        ],
        GlobalSecondaryIndexUpdates: [
          {
            Create: {
              IndexName: 'gsiUnused',
              KeySchema: [{ AttributeName: 'g1', KeyType: 'HASH' }],
              Projection: { ProjectionType: 'KEYS_ONLY' },
            },
          },
        ],
      }),
    )

    // The drop is synchronous: extraUnused is already absent from the
    // UpdateTable response, before any backfill starts.
    expect(sortedAttrDefs(updateRes.TableDescription!)).toEqual([
      { AttributeName: 'g1', AttributeType: 'S' },
      { AttributeName: 'pk', AttributeType: 'S' },
      { AttributeName: 'sk', AttributeType: 'S' },
    ])

    // Cleanup enablement: DeleteTable is rejected while an index is CREATING.
    await waitUntilActive(name, INDEX_WAIT_MS)

    // And the dropped definition stays dropped once the index is ACTIVE.
    const desc = await ddb.send(new DescribeTableCommand({ TableName: name }))
    expect(sortedAttrDefs(desc.Table!)).toEqual([
      { AttributeName: 'g1', AttributeType: 'S' },
      { AttributeName: 'pk', AttributeType: 'S' },
      { AttributeName: 'sk', AttributeType: 'S' },
    ])
  })
})

describe('UpdateTable — remove GSI', { tags: ['update-table', 'control-plane', 'slow', 'gsi'] }, () => {
  const tablesToCleanup: string[] = []

  afterAll(async () => {
    await Promise.all(tablesToCleanup.map(deleteTable))
  })

  it('removes a GSI from a table', { timeout: INDEX_TEST_TIMEOUT_MS }, async () => {
    const name = uniqueTableName('ut_gsi_remove')
    tablesToCleanup.push(name)
    // The table shape is deliberate: the GSI shares pk with the table key and
    // an LSI holds lsiSk, so the AttributeDefinitions assertion below can
    // discriminate a correct recompute from naive subtraction.
    await createTableWithLsiAndSharedKeyGsi(name)

    // Verify the GSI exists before removal
    const before = await ddb.send(new DescribeTableCommand({ TableName: name }))
    expect(before.Table!.GlobalSecondaryIndexes).toHaveLength(1)

    // Remove the GSI
    await ddb.send(
      new UpdateTableCommand({
        TableName: name,
        GlobalSecondaryIndexUpdates: [
          {
            Delete: { IndexName: 'existingGsi' },
          },
        ],
      }),
    )

    await waitUntilActive(name, INDEX_WAIT_MS)

    const after = await ddb.send(new DescribeTableCommand({ TableName: name }))
    // GSI list should be empty or undefined
    const gsis = after.Table!.GlobalSecondaryIndexes ?? []
    expect(gsis).toHaveLength(0)

    // Only the deleted index's orphaned key attribute (gsiSk) is pruned from
    // AttributeDefinitions. pk survives because the table key still uses it;
    // lsiSk survives because the LSI still does. Codifies observed AWS
    // behaviour (eu-west-2, 2026-07-12); AWS documents nothing about pruning.
    expect(sortedAttrDefs(after.Table!)).toEqual([
      { AttributeName: 'lsiSk', AttributeType: 'N' },
      { AttributeName: 'pk', AttributeType: 'S' },
      { AttributeName: 'sk', AttributeType: 'S' },
    ])
  })

  it('base table operations still work after removing a GSI', { timeout: INDEX_TEST_TIMEOUT_MS }, async () => {
    const name = uniqueTableName('ut_gsi_rm_ops')
    tablesToCleanup.push(name)
    await createTableWithGsi(name)

    // Remove the GSI
    await ddb.send(
      new UpdateTableCommand({
        TableName: name,
        GlobalSecondaryIndexUpdates: [
          {
            Delete: { IndexName: 'existingGsi' },
          },
        ],
      }),
    )

    await waitUntilActive(name, INDEX_WAIT_MS)

    // Put an item — should still work
    await ddb.send(
      new PutItemCommand({
        TableName: name,
        Item: {
          pk: { S: 'afterRemove' },
          sk: { S: '1' },
          data: { S: 'still works' },
        },
      }),
    )

    // Get the item back
    const res = await ddb.send(
      new GetItemCommand({
        TableName: name,
        Key: {
          pk: { S: 'afterRemove' },
          sk: { S: '1' },
        },
      }),
    )

    expect(res.Item).toBeDefined()
    expect(res.Item!.data.S).toBe('still works')

    // Query the base table
    const queryRes = await ddb.send(
      new QueryCommand({
        TableName: name,
        KeyConditionExpression: '#pk = :pk',
        ExpressionAttributeNames: { '#pk': 'pk' },
        ExpressionAttributeValues: { ':pk': { S: 'afterRemove' } },
      }),
    )

    expect(queryRes.Count).toBe(1)
  })
})

describe('UpdateTable — GSI validation', { tags: ['update-table', 'control-plane', 'slow', 'gsi', 'negative-path'] }, () => {
  const tablesToCleanup: string[] = []

  afterAll(async () => {
    await Promise.all(tablesToCleanup.map(deleteTable))
  })

  it('rejects adding a GSI with a name that already exists', { timeout: INDEX_TEST_TIMEOUT_MS }, async () => {
    const name = uniqueTableName('ut_gsi_dup')
    tablesToCleanup.push(name)
    await createTableWithGsi(name)

    await expectDynamoError(
      () =>
        ddb.send(
          new UpdateTableCommand({
            TableName: name,
            AttributeDefinitions: [
              { AttributeName: 'gsiPk', AttributeType: 'S' },
            ],
            GlobalSecondaryIndexUpdates: [
              {
                Create: {
                  IndexName: 'existingGsi',
                  KeySchema: [{ AttributeName: 'gsiPk', KeyType: 'HASH' }],
                  Projection: { ProjectionType: 'ALL' },
                },
              },
            ],
          }),
        ),
      'ValidationException',
    )
  })

  it('rejects adding a GSI with an attribute not in AttributeDefinitions', { timeout: TABLE_TEST_TIMEOUT_MS }, async () => {
    const name = uniqueTableName('ut_gsi_no_attr')
    tablesToCleanup.push(name)
    await createBaseTable(name)

    await expectDynamoError(
      () =>
        ddb.send(
          new UpdateTableCommand({
            TableName: name,
            // Intentionally omitting AttributeDefinitions for 'unknownAttr'
            GlobalSecondaryIndexUpdates: [
              {
                Create: {
                  IndexName: 'gsiBadAttr',
                  KeySchema: [{ AttributeName: 'unknownAttr', KeyType: 'HASH' }],
                  Projection: { ProjectionType: 'ALL' },
                },
              },
            ],
          }),
        ),
      'ValidationException',
    )
  })

  it('rejects a GSI keyed on a table attribute omitted from the request AttributeDefinitions', { timeout: TABLE_TEST_TIMEOUT_MS }, async () => {
    const name = uniqueTableName('ut_gsi_stored_attr')
    tablesToCleanup.push(name)
    await createBaseTable(name)

    // pk is defined on the table, but a new index's key attributes must all
    // appear in the request's own AttributeDefinitions — the stored
    // definitions do not satisfy the validation. The API reference's "must
    // include the key element(s) of the new index" is literal. Codifies
    // observed AWS behaviour (eu-west-2, 2026-07-12): a target that resolves
    // index keys from its stored definitions is too lenient and fails here.
    await expectDynamoError(
      () =>
        ddb.send(
          new UpdateTableCommand({
            TableName: name,
            AttributeDefinitions: [{ AttributeName: 'g3', AttributeType: 'S' }],
            GlobalSecondaryIndexUpdates: [
              {
                Create: {
                  IndexName: 'gsiSharedPk',
                  KeySchema: [
                    { AttributeName: 'pk', KeyType: 'HASH' },
                    { AttributeName: 'g3', KeyType: 'RANGE' },
                  ],
                  Projection: { ProjectionType: 'KEYS_ONLY' },
                },
              },
            ],
          }),
        ),
      'ValidationException',
    )
  })

  it('rejects removing a non-existent GSI', { timeout: TABLE_TEST_TIMEOUT_MS }, async () => {
    const name = uniqueTableName('ut_gsi_rm_none')
    tablesToCleanup.push(name)
    await createBaseTable(name)

    await expectDynamoError(
      () =>
        ddb.send(
          new UpdateTableCommand({
            TableName: name,
            GlobalSecondaryIndexUpdates: [
              {
                Delete: { IndexName: 'doesNotExist' },
              },
            ],
          }),
        ),
      'ResourceNotFoundException',
    )
  })
})

// What UpdateTable refuses in the request that asks for an index, before any
// index is built. One on-demand table and one provisioned table serve every
// case, since a refused request leaves the table as it was; each case names an
// index of its own so that a target which wrongly accepts one does not change
// the answer to the next.
describe('UpdateTable — GSI request validation', { tags: ['update-table', 'control-plane', 'slow', 'gsi', 'negative-path'] }, () => {
  const onDemand = uniqueTableName('ut_gsi_req')
  const provisioned = uniqueTableName('ut_gsi_req_p')
  const gk: AttributeDefinition = { AttributeName: 'gk', AttributeType: 'S' }
  const gk2: AttributeDefinition = { AttributeName: 'gk2', AttributeType: 'S' }

  const create = (IndexName: string, attribute = 'gk', extra: Partial<CreateGlobalSecondaryIndexAction> = {}) => ({
    Create: {
      IndexName,
      KeySchema: [{ AttributeName: attribute, KeyType: 'HASH' as const }],
      Projection: { ProjectionType: 'ALL' as const },
      ...extra,
    },
  })

  beforeAll(async () => {
    await ddb.send(
      new CreateTableCommand({
        TableName: onDemand,
        AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
        KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
        BillingMode: 'PAY_PER_REQUEST',
      }),
    )
    await ddb.send(
      new CreateTableCommand({
        TableName: provisioned,
        AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
        KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
        ProvisionedThroughput: { ReadCapacityUnits: 1, WriteCapacityUnits: 1 },
      }),
    )
    await Promise.all([waitUntilActive(onDemand), waitUntilActive(provisioned)])
  }, TABLE_TEST_TIMEOUT_MS)

  afterAll(async () => {
    await Promise.all([deleteTable(onDemand), deleteTable(provisioned)])
  })

  const ONE_AT_A_TIME =
    'Subscriber limit exceeded: Only 1 online index can be created or deleted simultaneously per table'

  it('refuses two index creates in one call', async () => {
    await expectDynamoError(
      () =>
        ddb.send(
          new UpdateTableCommand({
            TableName: onDemand,
            AttributeDefinitions: [gk, gk2],
            GlobalSecondaryIndexUpdates: [create('two-creates-a'), create('two-creates-b', 'gk2')],
          }),
        ),
      'LimitExceededException',
      ONE_AT_A_TIME,
    )
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/update-table-six-gsi-deletes-of-absent-indexes-limit-exceeded-rejected
  it('counts index changes before it looks the indexes up', async () => {
    // Neither index exists. One such delete alone is ResourceNotFoundException;
    // two in a call never get that far.
    await expectDynamoError(
      () =>
        ddb.send(
          new UpdateTableCommand({
            TableName: onDemand,
            GlobalSecondaryIndexUpdates: [
              { Delete: { IndexName: 'never-existed-a' } },
              { Delete: { IndexName: 'never-existed-b' } },
            ],
          }),
        ),
      'LimitExceededException',
      ONE_AT_A_TIME,
    )
  })

  it('refuses a create and a delete in one call', async () => {
    await expectDynamoError(
      () =>
        ddb.send(
          new UpdateTableCommand({
            TableName: onDemand,
            AttributeDefinitions: [gk],
            GlobalSecondaryIndexUpdates: [create('create-and-delete'), { Delete: { IndexName: 'never-existed-a' } }],
          }),
        ),
      'LimitExceededException',
      ONE_AT_A_TIME,
    )
  })

  it('refuses a new index without throughput on a provisioned table', async () => {
    await expectDynamoError(
      () =>
        ddb.send(
          new UpdateTableCommand({
            TableName: provisioned,
            AttributeDefinitions: [gk],
            GlobalSecondaryIndexUpdates: [create('no-throughput')],
          }),
        ),
      'ValidationException',
      'One or more parameter values were invalid: Both ReadCapacityUnits and WriteCapacityUnits must be specified for index: no-throughput',
    )
  })

  it('refuses throughput for a new index on an on-demand table', async () => {
    await expectDynamoError(
      () =>
        ddb.send(
          new UpdateTableCommand({
            TableName: onDemand,
            AttributeDefinitions: [gk],
            GlobalSecondaryIndexUpdates: [
              create('with-throughput', 'gk', {
                ProvisionedThroughput: { ReadCapacityUnits: 1, WriteCapacityUnits: 1 },
              }),
            ],
          }),
        ),
      'ValidationException',
      'One or more parameter values were invalid: Neither ReadCapacityUnits nor WriteCapacityUnits can be specified for index: with-throughput when BillingMode is PAY_PER_REQUEST',
    )
  })

  it('refuses an INCLUDE projection that names no attributes', async () => {
    await expectDynamoError(
      () =>
        ddb.send(
          new UpdateTableCommand({
            TableName: onDemand,
            AttributeDefinitions: [gk],
            GlobalSecondaryIndexUpdates: [create('include-nothing', 'gk', { Projection: { ProjectionType: 'INCLUDE' } })],
          }),
        ),
      'ValidationException',
      'One or more parameter values were invalid: ProjectionType is INCLUDE, but NonKeyAttributes is not specified',
    )
  })

  it('refuses a KEYS_ONLY projection that names attributes', async () => {
    await expectDynamoError(
      () =>
        ddb.send(
          new UpdateTableCommand({
            TableName: onDemand,
            AttributeDefinitions: [gk],
            GlobalSecondaryIndexUpdates: [
              create('keys-only-named', 'gk', {
                Projection: { ProjectionType: 'KEYS_ONLY', NonKeyAttributes: ['extra'] },
              }),
            ],
          }),
        ),
      'ValidationException',
      'One or more parameter values were invalid: ProjectionType is KEYS_ONLY, but NonKeyAttributes is specified',
    )
  })

  it('refuses a key schema with no HASH element', async () => {
    await expectDynamoError(
      () =>
        ddb.send(
          new UpdateTableCommand({
            TableName: onDemand,
            AttributeDefinitions: [gk],
            GlobalSecondaryIndexUpdates: [
              create('range-only', 'gk', { KeySchema: [{ AttributeName: 'gk', KeyType: 'RANGE' }] }),
            ],
          }),
        ),
      'ValidationException',
      'Invalid KeySchema: The first KeySchemaElement is not a HASH key type',
    )
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/update-table-gsi-add-duplicate-attribute-name-in-attribute-definitions-rejected
  it('refuses an attribute defined twice, and adds no index', async () => {
    await expectDynamoError(
      () =>
        ddb.send(
          new UpdateTableCommand({
            TableName: onDemand,
            AttributeDefinitions: [gk, { AttributeName: 'gk', AttributeType: 'N' }],
            GlobalSecondaryIndexUpdates: [create('defined-twice')],
          }),
        ),
      'ValidationException',
      'Attribute Name is duplicated: gk',
    )
    const described = await ddb.send(new DescribeTableCommand({ TableName: onDemand }))
    const names = (described.Table!.GlobalSecondaryIndexes ?? []).map((g) => g.IndexName)
    expect(names).not.toContain('defined-twice')
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/update-table-gsi-update-absent-index-or-table-rejected
  it('reports an Update of an index the table does not have as not found, on either billing mode', async () => {
    for (const TableName of [onDemand, provisioned]) {
      await expectDynamoError(
        () =>
          ddb.send(
            new UpdateTableCommand({
              TableName,
              GlobalSecondaryIndexUpdates: [
                {
                  Update: {
                    IndexName: 'never-existed-a',
                    ProvisionedThroughput: { ReadCapacityUnits: 1, WriteCapacityUnits: 1 },
                  },
                },
              ],
            }),
          ),
        'ResourceNotFoundException',
        `Requested resource not found: Index never-existed-a for table ${TableName}`,
      )
    }
  })
})

// One index built on a table that already holds items, and everything that can
// be read off that one build: what the request answers, what the index refuses
// while it is being created, which items the backfill takes, and how the
// finished index follows the table afterwards. An online index takes minutes
// to build on real DynamoDB, so the build is shared. It runs once, on the first
// test that asks for it, and a build that fails makes each test fail on its own
// rather than leaving them all skipped under a failed hook.
describe('UpdateTable — GSI built on a populated table', { tags: ['update-table', 'control-plane', 'slow', 'gsi'] }, () => {
  const table = uniqueTableName('ut_gsi_build')
  // A second table, for the one request that would take the first away from every other test.
  const tableToDelete = uniqueTableName('ut_gsi_build_del')
  const INDEX = 'by-gk'

  /** What one request sent during the build came back with: accepted, or refused with this error. */
  type Answer = { ok: true } | { ok: false; error: DynamoDBServiceException }

  interface Build {
    /** UpdateTable's own description of the table, straight after asking for the index. */
    announced: TableDescription
    /** True when that description showed the index as CREATING, so there was a build to probe. */
    sawCreating: boolean
    // What the target answered while the index was being created.
    queried: Answer
    scanned: Answer
    recreated: Answer
    wroteWrongType: Answer
  }

  // A request sent while the index is being created must not end the build for
  // every other test, whatever it comes back with. Its answer is kept, and the
  // one test that is about that request judges it.
  async function answerTo(request: () => Promise<unknown>): Promise<Answer> {
    try {
      await request()
      return { ok: true }
    } catch (error) {
      if (error instanceof DynamoDBServiceException) return { ok: false, error }
      throw error
    }
  }

  // DynamoDB's refusal of a second index change on a table that has one under
  // way. It arrives as a LimitExceededException, which the suite otherwise reads
  // as a throttle, but it is decided by the table's state and comes back the
  // same every time. A target that gives it where another error is expected has
  // answered, wrongly.
  const ONE_INDEX_CHANGE_AT_A_TIME = 'Only 1 online index can be created or deleted simultaneously per table'

  /** The request was refused with this error. An answer that is no answer at all is reported as such. */
  function expectRefused(answer: Answer, name: string, message: string): void {
    if (answer.ok) throw new Error(`expected ${name}, but the request was accepted`)
    if (answer.error.name !== name && !answer.error.message.includes(ONE_INDEX_CHANGE_AT_A_TIME)) {
      const noAnswer = indeterminateFrom(answer.error)
      if (noAnswer) throw noAnswer
    }
    expect(answer.error.name).toBe(name)
    expect(answer.error.message).toBe(message)
  }

  const put = (Item: Record<string, AttributeValue>) => ddb.send(new PutItemCommand({ TableName: table, Item }))
  const createIndex = (TableName = table) =>
    ddb.send(
      new UpdateTableCommand({
        TableName,
        AttributeDefinitions: [{ AttributeName: 'gk', AttributeType: 'S' }],
        GlobalSecondaryIndexUpdates: [
          {
            Create: {
              IndexName: INDEX,
              KeySchema: [{ AttributeName: 'gk', KeyType: 'HASH' }],
              Projection: { ProjectionType: 'INCLUDE', NonKeyAttributes: ['kept'] },
            },
          },
        ],
      }),
    )
  const queryIndex = (gk: string, extra: Partial<QueryCommandInput> = {}) =>
    ddb.send(
      new QueryCommand({
        TableName: table,
        IndexName: INDEX,
        KeyConditionExpression: 'gk = :gk',
        ExpressionAttributeValues: { ':gk': { S: gk } },
        ...extra,
      }),
    )

  let building: Promise<Build> | undefined
  /** The shared build: seed, ask for the index, probe it while it is created, wait for ACTIVE. */
  function built(): Promise<Build> {
    building ??= (async () => {
      await ddb.send(
        new CreateTableCommand({
          TableName: table,
          AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
          KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
          BillingMode: 'PAY_PER_REQUEST',
        }),
      )
      await waitUntilActive(table)

      for (const n of [1, 2, 3]) {
        await put({ pk: { S: `before-${n}` }, gk: { S: 'backfill' }, kept: { S: `kept-${n}` }, dropped: { S: `dropped-${n}` } })
      }
      await put({ pk: { S: 'before-keys-only' }, gk: { S: 'backfill' } })
      await put({ pk: { S: 'before-wrong-type' }, gk: { N: '5' }, kept: { S: 'kept' } })
      await put({ pk: { S: 'before-no-key' }, kept: { S: 'kept' } })
      await put({ pk: { S: 'before-wrong-type-fixed-later' }, gk: { N: '6' }, kept: { S: 'kept' } })

      const announced = (await createIndex()).TableDescription!
      const queried = await answerTo(() => queryIndex('backfill'))
      const scanned = await answerTo(() => ddb.send(new ScanCommand({ TableName: table, IndexName: INDEX })))
      const recreated = await answerTo(() => createIndex())
      const wroteWrongType = await answerTo(() => put({ pk: { S: 'during-wrong-type' }, gk: { N: '7' } }))
      await put({ pk: { S: 'during-build' }, gk: { S: 'backfill' }, kept: { S: 'kept-during' }, dropped: { S: 'dropped-during' } })

      await waitUntilActive(table, INDEX_WAIT_MS)
      const sawCreating = announced.GlobalSecondaryIndexes?.find((g) => g.IndexName === INDEX)?.IndexStatus === 'CREATING'
      return { announced, sawCreating, queried, scanned, recreated, wroteWrongType }
    })()
    return building
  }

  afterAll(async () => {
    await building?.catch(() => {})
    await Promise.all([deleteTable(table), deleteTable(tableToDelete)])
  })

  /**
   * The index entries under one index key, sorted by table key. An index is
   * eventually consistent, so this reads until the entries are the ones
   * expected or the wait for an index to settle runs out, and returns what it
   * last saw for the test to judge.
   */
  async function entries(gk: string, expectedPks: string[]): Promise<Record<string, AttributeValue>[]> {
    const want = [...expectedPks].sort()
    const deadline = Date.now() + CEILINGS.gsiConsistencyMs
    for (;;) {
      const items = ((await queryIndex(gk)).Items ?? []).sort((a, b) => a.pk.S!.localeCompare(b.pk.S!))
      const same = items.length === want.length && items.every((item, i) => item.pk.S === want[i])
      if (same || Date.now() >= deadline) return items
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
  }
  const pks = (items: Record<string, AttributeValue>[]) => items.map((item) => item.pk.S)

  // ── The request, and the index while it is being created ─────────────

  it('answers the request with the index CREATING and nothing backfilled', { timeout: BUILD_TEST_TIMEOUT_MS }, async () => {
    const { announced } = await built()
    expect(announced.TableStatus).toBe('UPDATING')
    const index = announced.GlobalSecondaryIndexes!.find((g) => g.IndexName === INDEX)!
    expect(index.IndexStatus).toBe('CREATING')
    expect(index.Backfilling).toBe(false)
    expect(index.ItemCount).toBe(0)
    expect(index.Projection).toEqual({ ProjectionType: 'INCLUDE', NonKeyAttributes: ['kept'] })
  })

  // The next three probe the index straight after the request, while real
  // DynamoDB is still creating it. A target whose index is ACTIVE at once has no
  // such window to observe, which the test above already records, so they skip
  // there rather than fail a second, third and fourth time for one difference.

  it('does not serve reads from the index while it is being created', { timeout: BUILD_TEST_TIMEOUT_MS }, async ({ skip }) => {
    const { sawCreating, queried, scanned } = await built()
    if (!sawCreating) skip()
    for (const answer of [queried, scanned]) {
      expectRefused(answer, 'ValidationException', `The table does not have the specified index: ${INDEX}`)
    }
  })

  it('refuses to create the same index again while it is being created', { timeout: BUILD_TEST_TIMEOUT_MS }, async ({ skip }) => {
    const { sawCreating, recreated } = await built()
    if (!sawCreating) skip()
    expectRefused(
      recreated,
      'ResourceInUseException',
      `Attempt to change a resource which is still in use: Index is being created.  Table: ${table} Index: ${INDEX}`,
    )
  })

  it('still accepts an index key of the wrong type while the index is being created', { timeout: BUILD_TEST_TIMEOUT_MS }, async ({ skip }) => {
    const { sawCreating, wroteWrongType } = await built()
    if (!sawCreating) skip()
    // The key type is enforced on writes only once the index is ACTIVE. Until
    // then the write lands in the table, and the backfill passes it over.
    if (!wroteWrongType.ok) throw indeterminateFrom(wroteWrongType.error) ?? wroteWrongType.error
    const stored = await ddb.send(
      new GetItemCommand({ TableName: table, Key: { pk: { S: 'during-wrong-type' } }, ConsistentRead: true }),
    )
    expect(stored.Item).toEqual({ pk: { S: 'during-wrong-type' }, gk: { N: '7' } })
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/gsi-creating-blocks-delete-table
  it('refuses to delete the table while the index is being created', { timeout: INDEX_TEST_TIMEOUT_MS }, async ({ skip }) => {
    await ddb.send(
      new CreateTableCommand({
        TableName: tableToDelete,
        AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
        KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
        BillingMode: 'PAY_PER_REQUEST',
      }),
    )
    await waitUntilActive(tableToDelete)
    await ddb.send(new PutItemCommand({ TableName: tableToDelete, Item: { pk: { S: 'before' }, gk: { S: 'backfill' } } }))
    await createIndex(tableToDelete)

    const describe = async () => (await ddb.send(new DescribeTableCommand({ TableName: tableToDelete }))).Table!
    const statusOf = (described: TableDescription) =>
      described.GlobalSecondaryIndexes?.find((g) => g.IndexName === INDEX)?.IndexStatus
    if (statusOf(await describe()) !== 'CREATING') skip()

    const deleted = await answerTo(() => ddb.send(new DeleteTableCommand({ TableName: tableToDelete })))
    // A table that kept its index build cannot be deleted until the index is
    // ACTIVE, so the wait is for the cleanup. It comes before the assertions so
    // that a wrong refusal still leaves a table that can be removed.
    let kept: TableDescription | undefined
    if (!deleted.ok) {
      kept = await describe()
      await waitUntilActive(tableToDelete, INDEX_WAIT_MS)
    }

    expectRefused(
      deleted,
      'ResourceInUseException',
      'Attempt to change a resource which is still in use: Cannot delete table while indexes are being created, updated, or deleted.',
    )
    // The refused request left the table and its index where they were.
    expect(kept!.TableStatus).not.toBe('DELETING')
    expect(kept!.GlobalSecondaryIndexes?.map((g) => g.IndexName)).toEqual([INDEX])
  })

  // ── What the backfill takes ──────────────────────────────────────────

  const BACKFILLED = ['before-1', 'before-2', 'before-3', 'before-keys-only', 'during-build']

  it('backfills every item that was there before the index', { timeout: BUILD_TEST_TIMEOUT_MS }, async () => {
    await built()
    const found = pks(await entries('backfill', BACKFILLED))
    expect(found).toEqual(expect.arrayContaining(['before-1', 'before-2', 'before-3', 'before-keys-only']))
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/gsi-added-online-indexes-items-written-while-it-builds
  it('indexes an item written while the index was being built', { timeout: BUILD_TEST_TIMEOUT_MS }, async () => {
    await built()
    expect(pks(await entries('backfill', BACKFILLED))).toContain('during-build')
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/gsi-added-to-a-populated-table-excludes-a-type-mismatched-item
  it('leaves out items whose index key is missing or of the wrong type', { timeout: BUILD_TEST_TIMEOUT_MS }, async () => {
    await built()
    await entries('backfill', BACKFILLED)
    // A Scan of the index sees every entry in it, under any key.
    const scanned: Record<string, AttributeValue>[] = []
    let ExclusiveStartKey: Record<string, AttributeValue> | undefined
    do {
      const page = await ddb.send(new ScanCommand({ TableName: table, IndexName: INDEX, ExclusiveStartKey }))
      scanned.push(...(page.Items ?? []))
      ExclusiveStartKey = page.LastEvaluatedKey
    } while (ExclusiveStartKey)
    const indexed = pks(scanned)
    expect(indexed).not.toContain('before-wrong-type')
    expect(indexed).not.toContain('before-no-key')
    expect(indexed).not.toContain('before-wrong-type-fixed-later')
    expect(indexed).not.toContain('during-wrong-type')
    // Left out of the index, not lost: the table still holds the item as written.
    const stored = await ddb.send(
      new GetItemCommand({ TableName: table, Key: { pk: { S: 'before-wrong-type' } }, ConsistentRead: true }),
    )
    expect(stored.Item).toEqual({ pk: { S: 'before-wrong-type' }, gk: { N: '5' }, kept: { S: 'kept' } })
  })

  // ── What the index holds, and what it will not return ────────────────

  // ported from aws-emulator-evaluation-suite: dynamodb/gsi-query-omits-attributes-the-projection-excludes
  it('holds only the keys and the projected attributes of a backfilled item', { timeout: BUILD_TEST_TIMEOUT_MS }, async () => {
    await built()
    const items = await entries('backfill', BACKFILLED)
    expect(items.find((item) => item.pk.S === 'before-1')).toEqual({
      pk: { S: 'before-1' },
      gk: { S: 'backfill' },
      kept: { S: 'kept-1' },
    })
    expect(items.find((item) => item.pk.S === 'before-keys-only')).toEqual({
      pk: { S: 'before-keys-only' },
      gk: { S: 'backfill' },
    })
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/scan-gsi-include-projection-unprojected-attribute-rejected-base-table-contrast
  it('refuses to return an attribute the index does not project', { timeout: BUILD_TEST_TIMEOUT_MS }, async () => {
    await built()
    const message = `One or more parameter values were invalid: Global secondary index ${INDEX} does not project [dropped]`
    await expectDynamoError(() => queryIndex('backfill', { ProjectionExpression: 'dropped' }), 'ValidationException', message)
    await expectDynamoError(
      () => ddb.send(new ScanCommand({ TableName: table, IndexName: INDEX, ProjectionExpression: 'pk, dropped' })),
      'ValidationException',
      message,
    )
    // The table itself projects everything, so the same projection is fine there.
    const fromTable = await ddb.send(new ScanCommand({ TableName: table, ProjectionExpression: 'pk, dropped' }))
    expect(fromTable.Items!.find((item) => item.pk.S === 'before-1')).toEqual({
      pk: { S: 'before-1' },
      dropped: { S: 'dropped-1' },
    })
  })

  describe('with the legacy parameters', { tags: ['legacy'] }, () => {
    it('refuses an AttributesToGet naming an attribute the index does not project', { timeout: BUILD_TEST_TIMEOUT_MS }, async () => {
      await built()
      await expectDynamoError(
        () =>
          ddb.send(
            new QueryCommand({
              TableName: table,
              IndexName: INDEX,
              KeyConditions: { gk: { ComparisonOperator: 'EQ', AttributeValueList: [{ S: 'backfill' }] } },
              AttributesToGet: ['dropped'],
            }),
          ),
        'ValidationException',
        `One or more parameter values were invalid: Global secondary index ${INDEX} does not project [dropped]`,
      )
    })
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/ddbgsi-query-filter-on-a-non-projected-attribute-rejected-while-scan-matches-nothing
  it('refuses a Query filter on an unprojected attribute, where a Scan filter matches nothing', { timeout: BUILD_TEST_TIMEOUT_MS }, async () => {
    await built()
    await entries('backfill', BACKFILLED)
    await expectDynamoError(
      () =>
        queryIndex('backfill', {
          FilterExpression: 'dropped = :d',
          ExpressionAttributeValues: { ':gk': { S: 'backfill' }, ':d': { S: 'dropped-1' } },
        }),
      'ValidationException',
      `One or more parameter values were invalid: Secondary index ${INDEX} does not project one or more filter attributes: [dropped]`,
    )
    // A Scan of the index accepts the same filter. The entries do not hold the
    // attribute, so none matches, though every entry is examined.
    const scan = await ddb.send(
      new ScanCommand({
        TableName: table,
        IndexName: INDEX,
        FilterExpression: 'dropped = :d',
        ExpressionAttributeValues: { ':d': { S: 'dropped-1' } },
      }),
    )
    expect(scan.Count).toBe(0)
    expect(scan.ScannedCount).toBeGreaterThanOrEqual(BACKFILLED.length)
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/query-select-all-attributes-on-partial-projection-gsi-rejected
  it('refuses Select ALL_ATTRIBUTES on an index that does not project everything', { timeout: BUILD_TEST_TIMEOUT_MS }, async () => {
    await built()
    await expectDynamoError(
      () => queryIndex('backfill', { Select: 'ALL_ATTRIBUTES' }),
      'ValidationException',
      `One or more parameter values were invalid: Select type ALL_ATTRIBUTES is not supported for global secondary index ${INDEX} because its projection type is not ALL`,
    )
  })

  // ── How the finished index follows the table ─────────────────────────

  it('refuses any update to an item left out for its key type, until the update fixes the key', { timeout: BUILD_TEST_TIMEOUT_MS }, async () => {
    await built()
    const Key = { pk: { S: 'before-wrong-type-fixed-later' } }
    // The update does not touch gk, but the item it would store still carries
    // a Number where the index wants a String.
    await expectDynamoError(
      () =>
        ddb.send(
          new UpdateItemCommand({
            TableName: table,
            Key,
            UpdateExpression: 'SET touched = :t',
            ExpressionAttributeValues: { ':t': { BOOL: true } },
          }),
        ),
      'ValidationException',
      'The update expression attempted to update the secondary index key to unsupported type',
    )
    await ddb.send(
      new UpdateItemCommand({
        TableName: table,
        Key,
        UpdateExpression: 'SET gk = :gk',
        ExpressionAttributeValues: { ':gk': { S: 'fixed' } },
      }),
    )
    expect(await entries('fixed', ['before-wrong-type-fixed-later'])).toEqual([
      { pk: { S: 'before-wrong-type-fixed-later' }, gk: { S: 'fixed' }, kept: { S: 'kept' } },
    ])
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/gsi-key-attribute-update-moves-the-index-entry
  it('moves the entry when the index key changes', { timeout: BUILD_TEST_TIMEOUT_MS }, async () => {
    await built()
    await put({ pk: { S: 'mover' }, gk: { S: 'move-from' }, kept: { S: 'kept' } })
    await put({ pk: { S: 'stayer' }, gk: { S: 'move-from' }, kept: { S: 'kept' } })
    expect(pks(await entries('move-from', ['mover', 'stayer']))).toEqual(['mover', 'stayer'])

    await ddb.send(
      new UpdateItemCommand({
        TableName: table,
        Key: { pk: { S: 'mover' } },
        UpdateExpression: 'SET gk = :gk',
        ExpressionAttributeValues: { ':gk': { S: 'move-to' } },
      }),
    )
    expect(pks(await entries('move-from', ['stayer']))).toEqual(['stayer'])
    expect(await entries('move-to', ['mover'])).toEqual([{ pk: { S: 'mover' }, gk: { S: 'move-to' }, kept: { S: 'kept' } }])
  })

  it('drops the entry when the index key is removed from the item', { timeout: BUILD_TEST_TIMEOUT_MS }, async () => {
    await built()
    await put({ pk: { S: 'unkeyed' }, gk: { S: 'unkey' }, kept: { S: 'kept' } })
    await put({ pk: { S: 'still-keyed' }, gk: { S: 'unkey' } })
    expect(pks(await entries('unkey', ['still-keyed', 'unkeyed']))).toEqual(['still-keyed', 'unkeyed'])

    await ddb.send(
      new UpdateItemCommand({ TableName: table, Key: { pk: { S: 'unkeyed' } }, UpdateExpression: 'REMOVE gk' }),
    )
    expect(pks(await entries('unkey', ['still-keyed']))).toEqual(['still-keyed'])
    // The item stays in the table; only its place in the index goes.
    const stored = await ddb.send(new GetItemCommand({ TableName: table, Key: { pk: { S: 'unkeyed' } }, ConsistentRead: true }))
    expect(stored.Item).toEqual({ pk: { S: 'unkeyed' }, kept: { S: 'kept' } })
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/ddbgsi-base-item-delete-removes-the-index-entry-while-a-sibling-survives
  it('drops the entry when the item is deleted, leaving a sibling under the same key', { timeout: BUILD_TEST_TIMEOUT_MS }, async () => {
    await built()
    await put({ pk: { S: 'deleted' }, gk: { S: 'delete' } })
    await put({ pk: { S: 'survivor' }, gk: { S: 'delete' } })
    expect(pks(await entries('delete', ['deleted', 'survivor']))).toEqual(['deleted', 'survivor'])

    await ddb.send(new DeleteItemCommand({ TableName: table, Key: { pk: { S: 'deleted' } } }))
    expect(await entries('delete', ['survivor'])).toEqual([{ pk: { S: 'survivor' }, gk: { S: 'delete' } }])
  })

  it('follows a projected attribute and ignores an unprojected one', { timeout: BUILD_TEST_TIMEOUT_MS }, async () => {
    await built()
    await put({ pk: { S: 'edited' }, gk: { S: 'edit' }, kept: { S: 'old' }, dropped: { S: 'old' } })
    await entries('edit', ['edited'])
    await ddb.send(
      new UpdateItemCommand({
        TableName: table,
        Key: { pk: { S: 'edited' } },
        UpdateExpression: 'SET kept = :new, dropped = :new, added = :new',
        ExpressionAttributeValues: { ':new': { S: 'new' } },
      }),
    )
    // Read until the projected attribute has caught up, then judge the whole entry.
    const deadline = Date.now() + CEILINGS.gsiConsistencyMs
    let entry: Record<string, AttributeValue> | undefined
    do {
      entry = (await queryIndex('edit')).Items?.[0]
    } while (entry?.kept?.S !== 'new' && Date.now() < deadline)
    expect(entry).toEqual({ pk: { S: 'edited' }, gk: { S: 'edit' }, kept: { S: 'new' } })
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/ddbgsi-index-gains-no-entry-when-a-conditional-write-is-rejected
  it('leaves the entry where it was when a conditional write is refused', { timeout: BUILD_TEST_TIMEOUT_MS }, async () => {
    await built()
    await put({ pk: { S: 'guarded' }, gk: { S: 'guard-from' }, kept: { S: 'kept' } })
    await entries('guard-from', ['guarded'])
    await expectDynamoError(
      () =>
        ddb.send(
          new UpdateItemCommand({
            TableName: table,
            Key: { pk: { S: 'guarded' } },
            UpdateExpression: 'SET gk = :gk',
            ConditionExpression: 'attribute_not_exists(pk)',
            ExpressionAttributeValues: { ':gk': { S: 'guard-to' } },
          }),
        ),
      'ConditionalCheckFailedException',
    )
    // Nothing should move, so there is nothing to wait for: give the index the
    // time a real move would take, then look at both keys.
    await new Promise((resolve) => setTimeout(resolve, 1500))
    expect(pks((await queryIndex('guard-to')).Items ?? [])).toEqual([])
    expect(await entries('guard-from', ['guarded'])).toEqual([
      { pk: { S: 'guarded' }, gk: { S: 'guard-from' }, kept: { S: 'kept' } },
    ])
  })
})
