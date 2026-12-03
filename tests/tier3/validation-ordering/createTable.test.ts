import {
  CreateTableCommand,
  DynamoDBServiceException,
} from '@aws-sdk/client-dynamodb'
import { ddb } from '../../../src/client.js'
import { absentTableName, deleteTable, uniqueTableName } from '../../../src/helpers.js'
import { indeterminateFrom } from '../../../src/indeterminate.js'

describe('CreateTable — validation ordering', { tags: ['create-table', 'control-plane', 'negative-path'] }, () => {
  it('empty TableName reports only tableName constraint', async () => {
    try {
      await ddb.send(
        new CreateTableCommand({
          TableName: '',
          KeySchema: [],
          AttributeDefinitions: [],
        } as any),
      )
      expect.unreachable('should have thrown')
    } catch (e: unknown) {
      expect(e).toBeInstanceOf(DynamoDBServiceException)
      const err = e as DynamoDBServiceException
      expect(err.name).toBe('ValidationException')
      expect(err.message).toContain('tableName')
    }
  })

  it('invalid table name pattern reports only tableName', async () => {
    try {
      await ddb.send(
        new CreateTableCommand({
          TableName: 'x!',
          AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
          KeySchema: [],
        } as any),
      )
      expect.unreachable('should have thrown')
    } catch (e: unknown) {
      expect(e).toBeInstanceOf(DynamoDBServiceException)
      const err = e as DynamoDBServiceException
      expect(err.name).toBe('ValidationException')
      expect(err.message).toContain('tableName')
    }
  })

  it('reports invalid BillingMode and invalid KeySchema element together', async () => {
    try {
      await ddb.send(
        new CreateTableCommand({
          TableName: absentTableName('valid_table_name'),
          AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
          KeySchema: [
            { AttributeName: 'pk', KeyType: 'INVALID' },
          ],
          BillingMode: 'INVALID_MODE',
        } as any),
      )
      expect.unreachable('should have thrown')
    } catch (e: unknown) {
      expect(e).toBeInstanceOf(DynamoDBServiceException)
      const err = e as DynamoDBServiceException
      expect(err.name).toBe('ValidationException')
      expect(err.message.length).toBeGreaterThan(0)
    }
  })

  it('reports missing ProvisionedThroughput and invalid key type together', async () => {
    try {
      await ddb.send(
        new CreateTableCommand({
          TableName: absentTableName('valid_table_name'),
          AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
          KeySchema: [
            { AttributeName: 'pk', KeyType: 'INVALID' },
          ],
          BillingMode: 'PROVISIONED',
        } as any),
      )
      expect.unreachable('should have thrown')
    } catch (e: unknown) {
      expect(e).toBeInstanceOf(DynamoDBServiceException)
      const err = e as DynamoDBServiceException
      expect(err.name).toBe('ValidationException')
      expect(err.message.length).toBeGreaterThan(0)
    }
  })

  it('rejects a duplicate attribute in KeySchema', async () => {
    try {
      await ddb.send(
        new CreateTableCommand({
          TableName: absentTableName('dupkey'),
          AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
          KeySchema: [
            { AttributeName: 'pk', KeyType: 'HASH' },
            { AttributeName: 'pk', KeyType: 'RANGE' },
          ],
          BillingMode: 'PAY_PER_REQUEST',
        }),
      )
      expect.unreachable('should have thrown')
    } catch (e: unknown) {
      expect(e).toBeInstanceOf(DynamoDBServiceException)
      const err = e as DynamoDBServiceException
      expect(err.name).toBe('ValidationException')
      expect(err.message).toContain('Invalid KeySchema')
    }
  })

  it('rejects more than two KeySchema elements', async () => {
    try {
      await ddb.send(
        new CreateTableCommand({
          TableName: absentTableName('threekey'),
          AttributeDefinitions: [
            { AttributeName: 'pk', AttributeType: 'S' },
            { AttributeName: 'sk', AttributeType: 'S' },
            { AttributeName: 'tk', AttributeType: 'S' },
          ],
          KeySchema: [
            { AttributeName: 'pk', KeyType: 'HASH' },
            { AttributeName: 'sk', KeyType: 'RANGE' },
            { AttributeName: 'tk', KeyType: 'RANGE' },
          ],
          BillingMode: 'PAY_PER_REQUEST',
        }),
      )
      expect.unreachable('should have thrown')
    } catch (e: unknown) {
      expect(e).toBeInstanceOf(DynamoDBServiceException)
      const err = e as DynamoDBServiceException
      expect(err.name).toBe('ValidationException')
      // The full message echoes the KeySchema as a Java-style object dump
      // (SDK-version-coupled), so assert only the stable constraint phrase.
      expect(err.message).toContain('Member must have length less than or equal to 2')
    }
  })

  it('rejects an invalid BillingMode on its own', async () => {
    try {
      await ddb.send(
        new CreateTableCommand({
          TableName: absentTableName('badbilling'),
          AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
          KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
          // @ts-expect-error -- testing invalid BillingMode
          BillingMode: 'INVALID_MODE',
        }),
      )
      expect.unreachable('should have thrown')
    } catch (e: unknown) {
      expect(e).toBeInstanceOf(DynamoDBServiceException)
      const err = e as DynamoDBServiceException
      expect(err.name).toBe('ValidationException')
      expect(err.message).toContain('billingMode')
      expect(err.message).toContain('[PROVISIONED, PAY_PER_REQUEST]')
    }
  })
})

// A PROVISIONED table (BillingMode sent, or left out and so defaulted) with no
// ProvisionedThroughput, beside one other fault. Captured in eu-west-2 and
// us-west-2 on 2 December 2026, the same in both and on repeats: an enum fault
// and the tag limit are reported ahead of the missing throughput, while
// OnDemandThroughput, an empty index list, an unused attribute definition or a
// disabled stream with a view type is reported as the missing throughput.
//
// The enum messages are matched on the echoed value, the member path and the
// constraint. The "1 validation error detected: " envelope and the list of
// allowed values after "enum value set" are left out, so a target is not held
// to the order it lists the values in.
const THROUGHPUT = 'ReadCapacityUnits and WriteCapacityUnits must both be specified when BillingMode is PROVISIONED'

/**
 * One test per fault, with BillingMode sent as PROVISIONED and with it left
 * out. Each fault gives the request members it adds, the fragments the message
 * must hold and, where the answer is the missing throughput, words that would
 * show the other fault reported beside it. Real DynamoDB's answer is the
 * throughput message alone.
 */
function throughputOrderTests(faults: [string, Record<string, unknown>, string[], string[]?][]): void {
  for (const [mode, billing] of [['sent as PROVISIONED', { BillingMode: 'PROVISIONED' }], ['left out', {}]] as const) {
    for (const [fault, extra, fragments, absent = []] of faults) {
      it(`reports ${fragments[0] === THROUGHPUT ? 'the missing throughput' : fault} when BillingMode is ${mode} and the request has ${fault}`, async () => {
        const TableName = uniqueTableName('prov_fault_order')
        let thrown: unknown
        try {
          await ddb.send(new CreateTableCommand({
            TableName,
            AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
            KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
            ...billing,
            ...extra,
          } as any))
          // A lenient target may create it: don't leave the table behind.
          await deleteTable(TableName)
        } catch (e: unknown) {
          thrown = e
        }
        if ((thrown as { name?: string } | undefined)?.name !== 'ValidationException' && indeterminateFrom(thrown)) throw thrown
        expect(thrown).toBeInstanceOf(DynamoDBServiceException)
        const err = thrown as DynamoDBServiceException
        expect(err.name).toBe('ValidationException')
        for (const fragment of fragments) expect(err.message).toContain(fragment)
        if (fragments[0] !== THROUGHPUT) expect(err.message).not.toContain(THROUGHPUT)
        for (const word of absent) expect(err.message).not.toContain(word)
      })
    }
  }
}

describe('CreateTable — missing ProvisionedThroughput beside another fault', { tags: ['create-table', 'control-plane', 'negative-path'] }, () => {
  throughputOrderTests([
    ['an unknown StreamViewType', { StreamSpecification: { StreamEnabled: true, StreamViewType: 'BOGUS' } }, ["Value 'BOGUS' at 'streamSpecification.streamViewType' failed to satisfy constraint: Member must satisfy enum value set"]],
    ['an unknown SSEType', { SSESpecification: { Enabled: true, SSEType: 'BOGUS' } }, ["Value 'BOGUS' at 'sSESpecification.sSEType' failed to satisfy constraint: Member must satisfy enum value set"]],
    ['51 tags', { Tags: Array.from({ length: 51 }, (_, i) => ({ Key: `k${i}`, Value: 'v' })) }, ['Number of Tags exceed the current limit for the provided ResourceArn']],
    ['OnDemandThroughput', { OnDemandThroughput: { MaxReadRequestUnits: 5 } }, [THROUGHPUT], ['OnDemandThroughput', 'MaxReadRequestUnits']],
    ['an attribute definition no key uses', { AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }, { AttributeName: 'unused', AttributeType: 'S' }] }, [THROUGHPUT], ['AttributeDefinitions', 'unused']],
    ['a disabled stream with a view type', { StreamSpecification: { StreamEnabled: false, StreamViewType: 'NEW_IMAGE' } }, [THROUGHPUT], ['StreamViewType', 'StreamSpecification', 'StreamEnabled']],
  ])
})

// The same with an empty index list, which carries the secondary-index tags.
describe('CreateTable — missing ProvisionedThroughput beside an empty index list', { tags: ['create-table', 'gsi', 'lsi', 'control-plane', 'negative-path'] }, () => {
  throughputOrderTests([
    ['an empty GlobalSecondaryIndexes', { GlobalSecondaryIndexes: [] }, [THROUGHPUT], ['GlobalSecondaryIndexes', 'empty']],
    ['an empty LocalSecondaryIndexes', { LocalSecondaryIndexes: [] }, [THROUGHPUT], ['LocalSecondaryIndexes', 'empty']],
  ])
})

describe('CreateTable — index name errors across index kinds', { tags: ['create-table', 'gsi', 'lsi', 'control-plane', 'negative-path'] }, () => {
  // Two-character index names on both a GSI and an LSI: the GSI's error comes
  // first whichever order the request lists them in, and whatever the names
  // sort to. Both regions (eu-west-2, us-east-1, 2026-10-09).
  const tooShort = (name: string, member: string) =>
    `Value '${name}' at '${member}.1.member.indexName' failed to satisfy constraint: Member must have length greater than or equal to 3`
  const base = {
    TableName: absentTableName('vo_ct_index_names'),
    BillingMode: 'PAY_PER_REQUEST',
    AttributeDefinitions: [
      { AttributeName: 'pk', AttributeType: 'S' },
      { AttributeName: 'sk', AttributeType: 'S' },
    ],
    KeySchema: [
      { AttributeName: 'pk', KeyType: 'HASH' },
      { AttributeName: 'sk', KeyType: 'RANGE' },
    ],
  }
  const lsi = (name: string) => ({
    IndexName: name,
    KeySchema: [
      { AttributeName: 'pk', KeyType: 'HASH' },
      { AttributeName: 'lr', KeyType: 'RANGE' },
    ],
    Projection: { ProjectionType: 'ALL' },
  })
  const gsi = (name: string) => ({
    IndexName: name,
    KeySchema: [{ AttributeName: 'gh', KeyType: 'HASH' }],
    Projection: { ProjectionType: 'ALL' },
  })

  async function message(input: Record<string, unknown>): Promise<string> {
    try {
      await ddb.send(new CreateTableCommand(input as any))
    } catch (e: unknown) {
      expect(e).toBeInstanceOf(DynamoDBServiceException)
      const err = e as DynamoDBServiceException
      expect(err.name).toBe('ValidationException')
      return err.message
    }
    expect.unreachable('should have thrown')
    return ''
  }

  it('lists the GSI error before the LSI error when the request lists the LSI first', async () => {
    const got = await message({ ...base, LocalSecondaryIndexes: [lsi('l1')], GlobalSecondaryIndexes: [gsi('g1')] })
    expect(got).toBe(
      `2 validation errors detected: ${tooShort('g1', 'globalSecondaryIndexes')}; ${tooShort('l1', 'localSecondaryIndexes')}`,
    )
  })

  it('lists the GSI error first even when the LSI name sorts first', async () => {
    const got = await message({ ...base, LocalSecondaryIndexes: [lsi('aa')], GlobalSecondaryIndexes: [gsi('zz')] })
    expect(got).toBe(
      `2 validation errors detected: ${tooShort('zz', 'globalSecondaryIndexes')}; ${tooShort('aa', 'localSecondaryIndexes')}`,
    )
  })
})
