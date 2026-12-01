import {
  CreateTableCommand,
  DescribeTableCommand,
  DynamoDBServiceException,
  TagResourceCommand,
  UntagResourceCommand,
  ListTagsOfResourceCommand,
  type Tag,
} from '@aws-sdk/client-dynamodb'
import { ddb } from '../../../src/client.js'
import { skipUnlessSupported } from '../../../src/infra.js'
import {
  absentTableName,
  uniqueTableName,
  waitUntilActive,
  deleteTable,
  expectDynamoError,
} from '../../../src/helpers.js'

async function waitForTags(arn: string, expectedCount: number, timeoutMs = 10_000): Promise<any> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const res = await ddb.send(new ListTagsOfResourceCommand({ ResourceArn: arn }))
    if ((res.Tags?.length ?? 0) >= expectedCount) return res
    await new Promise(r => setTimeout(r, 500))
  }
  throw new Error(`Timeout waiting for ${expectedCount} tags`)
}

async function waitForTagCount(arn: string, expectedCount: number, timeoutMs = 10_000): Promise<any> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const res = await ddb.send(new ListTagsOfResourceCommand({ ResourceArn: arn }))
    if ((res.Tags?.length ?? 0) === expectedCount) return res
    await new Promise(r => setTimeout(r, 500))
  }
  throw new Error(`Timeout waiting for exactly ${expectedCount} tags`)
}

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** The whole message, not a part of it. */
const exactly = (text: string): RegExp => new RegExp(`^${escapeRegExp(text)}$`)

// What a table, or a CreateTable, answers to tags it will not take. Captured in
// eu-west-2 and us-west-2, 2026-11-30.
const TOO_MANY_TAGS = 'Number of Tags exceed the current limit for the provided ResourceArn'
const duplicateKey = (key: string): string =>
  `Duplicate Tag Keys provided as input: Duplicate Tag Key found ${key}`
const reservedKey = (key: string): string => `Tag Key cannot be prefixed with aws:, Key: ${key}`

/** This many tags with distinct keys: `<prefix>0`, `<prefix>1` and so on. */
const numbered = (prefix: string, count: number): Tag[] =>
  Array.from({ length: count }, (_, i) => ({ Key: `${prefix}${i}`, Value: `v${i}` }))

const byKey = (tags: Tag[]): Tag[] => [...tags].sort((a, b) => (a.Key! < b.Key! ? -1 : 1))

/** Create an on-demand table with a string hash key and answer with its ARN. */
async function createTaggableTable(TableName: string): Promise<string> {
  await ddb.send(
    new CreateTableCommand({
      TableName,
      AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
      KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
      BillingMode: 'PAY_PER_REQUEST',
    }),
  )
  await waitUntilActive(TableName)
  const arn = (await ddb.send(new DescribeTableCommand({ TableName }))).Table?.TableArn
  if (!arn) throw new Error(`DescribeTable returned no TableArn for ${TableName}`)
  return arn
}

/**
 * A change to a table's tags, asked again while the table is busy.
 *
 * For a few seconds after it accepts a TagResource or an UntagResource for a
 * table, DynamoDB answers a further one on that table with
 * LimitExceededException ("Table tags are being updated"), whatever the new
 * call holds and after ListTagsOfResource already shows the earlier change.
 * That is no answer about the call, so it is repeated until the table gives one.
 */
async function onceIdle<T>(send: () => Promise<T>, timeoutMs = 30_000): Promise<T> {
  const start = Date.now()
  for (;;) {
    try {
      return await send()
    } catch (e: unknown) {
      const busy = e instanceof DynamoDBServiceException && e.name === 'LimitExceededException'
      if (!busy || Date.now() - start >= timeoutMs) throw e
      await new Promise((r) => setTimeout(r, 500))
    }
  }
}

const tagOnceIdle = (ResourceArn: string, Tags: Tag[]) =>
  onceIdle(() => ddb.send(new TagResourceCommand({ ResourceArn, Tags })))

describe('Tags — basic', { tags: ['resource-tags', 'control-plane'] }, () => {
  // A well-formed ARN naming a table the target can't own (foreign account,
  // never created) is rejected by an implementing target - AccessDenied or a
  // not-found, not an unsupported fault - and the call reads nothing, so the
  // probe leaves no trace.
  skipUnlessSupported(() =>
    ddb.send(new ListTagsOfResourceCommand({
      ResourceArn: 'arn:aws:dynamodb:us-east-1:000000000000:table/probe',
    })))

  const tableName = uniqueTableName('tags')
  let tableArn: string

  beforeAll(async () => {
    await ddb.send(
      new CreateTableCommand({
        TableName: tableName,
        AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
        KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
        BillingMode: 'PAY_PER_REQUEST',
      }),
    )
    await waitUntilActive(tableName)

    const desc = await ddb.send(
      new DescribeTableCommand({ TableName: tableName }),
    )
    tableArn = desc.Table!.TableArn!
  })

  afterAll(async () => {
    await deleteTable(tableName)
  })

  it('adds tags to a table', async () => {
    const res = await ddb.send(
      new TagResourceCommand({
        ResourceArn: tableArn,
        Tags: [
          { Key: 'env', Value: 'test' },
          { Key: 'project', Value: 'conformity' },
        ],
      }),
    )

    // TagResource returns no meaningful body — success is no error
    expect(res.$metadata.httpStatusCode).toBe(200)
  })

  it('lists tags and verifies they match what was added', async () => {
    const res = await waitForTags(tableArn, 2)

    expect(res.Tags).toBeDefined()
    const tags = res.Tags!
    expect(tags).toEqual(
      expect.arrayContaining([
        { Key: 'env', Value: 'test' },
        { Key: 'project', Value: 'conformity' },
      ]),
    )
  })

  it('adds additional tags and verifies all tags are present', async () => {
    await tagOnceIdle(tableArn, [{ Key: 'team', Value: 'platform' }])

    const res = await waitForTags(tableArn, 3)

    const tags = res.Tags!
    expect(tags).toEqual(
      expect.arrayContaining([
        { Key: 'env', Value: 'test' },
        { Key: 'project', Value: 'conformity' },
        { Key: 'team', Value: 'platform' },
      ]),
    )
  })

  it('removes specific tag keys with UntagResource', async () => {
    await onceIdle(() =>
      ddb.send(
        new UntagResourceCommand({
          ResourceArn: tableArn,
          TagKeys: ['team'],
        }),
      ),
    )

    const res = await waitForTagCount(tableArn, 2)

    const tags = res.Tags!
    const tagKeys = tags.map((t: any) => t.Key)
    expect(tagKeys).not.toContain('team')
    expect(tagKeys).toContain('env')
    expect(tagKeys).toContain('project')
  })

  it('verifies removed tags are gone after untag', async () => {
    // Remove the remaining 'project' tag
    await onceIdle(() =>
      ddb.send(
        new UntagResourceCommand({
          ResourceArn: tableArn,
          TagKeys: ['project'],
        }),
      ),
    )

    const res = await waitForTagCount(tableArn, 1)

    const tags = res.Tags!
    const tagKeys = tags.map((t: any) => t.Key)
    expect(tagKeys).not.toContain('project')
    expect(tagKeys).toContain('env')
  })

  it('overwrites an existing tag with the same key but different value', async () => {
    await tagOnceIdle(tableArn, [{ Key: 'env', Value: 'production' }])

    // Wait for the new value to propagate (tags are eventually consistent)
    const start = Date.now()
    let envValue = ''
    while (Date.now() - start < 15_000) {
      const res = await ddb.send(new ListTagsOfResourceCommand({ ResourceArn: tableArn }))
      const envTag = res.Tags?.find((t: any) => t.Key === 'env')
      if (envTag?.Value === 'production') {
        envValue = envTag.Value
        break
      }
      await new Promise(r => setTimeout(r, 500))
    }
    expect(envValue).toBe('production')
  })
})

describe('Tags — validation', { tags: ['resource-tags', 'control-plane', 'negative-path'] }, () => {
  // A well-formed ARN naming a table the target can't own (foreign account,
  // never created) is rejected by an implementing target - AccessDenied or a
  // not-found, not an unsupported fault - and the call reads nothing, so the
  // probe leaves no trace.
  skipUnlessSupported(() =>
    ddb.send(new ListTagsOfResourceCommand({
      ResourceArn: 'arn:aws:dynamodb:us-east-1:000000000000:table/probe',
    })))

  // A table for the refusals that have to be sent to one.
  const tablesToCleanup: string[] = []

  afterAll(async () => {
    // A table still being created cannot be deleted until it is ACTIVE.
    await Promise.all(
      tablesToCleanup.map((name) => waitUntilActive(name).then(() => deleteTable(name)).catch(() => {})),
    )
  })

  // Made by the first test that asks, so a failure to make it fails that test
  // and the ones after it, and a target without tagging is skipped before it is made.
  let shared: Promise<string> | undefined
  const sharedTableArn = (): Promise<string> =>
    (shared ??= (async () => {
      const name = uniqueTableName('tags_refused')
      tablesToCleanup.push(name)
      return createTaggableTable(name)
    })())

  it('rejects TagResource with an invalid ARN format', async () => {
    await expectDynamoError(
      () =>
        ddb.send(
          new TagResourceCommand({
            ResourceArn: 'not-a-valid-arn',
            Tags: [{ Key: 'env', Value: 'test' }],
          }),
        ),
      'ValidationException',
    )
  })

  it('rejects ListTagsOfResource with a non-existent ARN', async () => {
    try {
      await ddb.send(
        new ListTagsOfResourceCommand({
          ResourceArn:
            'arn:aws:dynamodb:us-east-1:000000000000:table/nonexistent_table_xyz',
        }),
      )
      expect.unreachable('should have thrown')
    } catch (e: unknown) {
      expect(e).toBeDefined()
      expect((e as Error).name).toBe('AccessDeniedException')
    }
  })

  it('refuses a key sent twice in one call, whatever its values', async () => {
    const arn = await sharedTableArn()

    await expectDynamoError(
      () =>
        ddb.send(
          new TagResourceCommand({
            ResourceArn: arn,
            Tags: [
              { Key: 'dup', Value: 'first' },
              { Key: 'dup', Value: 'second' },
            ],
          }),
        ),
      'ValidationException',
      exactly(duplicateKey('dup')),
    )
  })

  // 51 entries is one more than a table may hold, but only 50 keys are named.
  // The repeated key is what DynamoDB reports, and none of the keys is applied.
  it('reports 51 entries naming 50 keys as a repeated key, not as too many tags', async () => {
    const arn = await sharedTableArn()

    await expectDynamoError(
      () =>
        ddb.send(
          new TagResourceCommand({
            ResourceArn: arn,
            Tags: [...numbered('k', 50), { Key: 'k0', Value: 'v0' }],
          }),
        ),
      'ValidationException',
      exactly(duplicateKey('k0')),
    )
    const listed = await ddb.send(new ListTagsOfResourceCommand({ ResourceArn: arn }))
    expect(listed.Tags ?? []).toEqual([])
  })

  it('answers ResourceNotFoundException, naming the ARN, for a table that does not exist', async () => {
    const absent = (await sharedTableArn()).replace(/table\/.*$/, `table/${absentTableName('tags_absent_table')}`)

    await expectDynamoError(
      () => ddb.send(new TagResourceCommand({ ResourceArn: absent, Tags: [{ Key: 'env', Value: 'test' }] })),
      'ResourceNotFoundException',
      exactly(`Requested resource not found: ResourceArn: ${absent} not found`),
    )
  })

  // The tags are checked before the table is looked for, so a table that does
  // not exist is not what these two calls are told.
  it('reports too many tags, or a key starting aws:, ahead of a table that does not exist', async () => {
    const absent = (await sharedTableArn()).replace(/table\/.*$/, `table/${absentTableName('tags_absent_table')}`)

    await expectDynamoError(
      () => ddb.send(new TagResourceCommand({ ResourceArn: absent, Tags: numbered('k', 51) })),
      'ValidationException',
      exactly(TOO_MANY_TAGS),
    )
    await expectDynamoError(
      () => ddb.send(new TagResourceCommand({ ResourceArn: absent, Tags: [{ Key: 'aws:reserved', Value: 'x' }] })),
      'ValidationException',
      exactly(reservedKey('aws:reserved')),
    )
  })
})

describe('Tags — CreateTable validation', { tags: ['resource-tags', 'create-table', 'control-plane', 'negative-path'] }, () => {
  skipUnlessSupported(() =>
    ddb.send(new ListTagsOfResourceCommand({
      ResourceArn: 'arn:aws:dynamodb:us-east-1:000000000000:table/probe',
    })))

  // The tables a refused CreateTable names, in case a target creates them.
  const tablesToCleanup: string[] = []

  afterAll(async () => {
    // A table that was created after all cannot be deleted until it is ACTIVE.
    await Promise.all(
      tablesToCleanup.map((name) => waitUntilActive(name).then(() => deleteTable(name)).catch(() => {})),
    )
  })

  /** CreateTable carrying these tags. */
  const createWithTags = (base: string, Tags: Tag[]) => () => {
    const TableName = uniqueTableName(base)
    tablesToCleanup.push(TableName)
    return ddb.send(
      new CreateTableCommand({
        TableName,
        AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
        KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
        BillingMode: 'PAY_PER_REQUEST',
        Tags,
      }),
    )
  }

  it('CreateTable refuses Tags holding a key that starts aws:', async () => {
    await expectDynamoError(
      createWithTags('tags_ct_reserved', [
        { Key: 'env', Value: 'test' },
        { Key: 'aws:reserved', Value: 'x' },
      ]),
      'ValidationException',
      exactly(reservedKey('aws:reserved')),
    )
  })

  it('CreateTable refuses 51 Tags', async () => {
    await expectDynamoError(
      createWithTags('tags_ct_51', numbered('k', 51)),
      'ValidationException',
      exactly(TOO_MANY_TAGS),
    )
  })

  it('CreateTable refuses a key sent twice in Tags', async () => {
    await expectDynamoError(
      createWithTags('tags_ct_dup', [
        { Key: 'dup', Value: 'first' },
        { Key: 'dup', Value: 'second' },
      ]),
      'ValidationException',
      exactly(duplicateKey('dup')),
    )
  })
})

// A table holds 50 tags at most. The limit is on the keys the table would hold
// once the call is applied, so a call naming keys the table already holds
// counts each of them once. The tests run in order on one table and each adds
// to what the one before left, topping the table up first if it has to.
// Captured in eu-west-2 and us-west-2, 2026-11-30.
describe('Tags — the 50-tag limit and reserved keys', { tags: ['resource-tags', 'control-plane'] }, () => {
  // A well-formed ARN naming a table the target can't own (foreign account,
  // never created) is rejected by an implementing target - AccessDenied or a
  // not-found, not an unsupported fault - and the call reads nothing, so the
  // probe leaves no trace.
  skipUnlessSupported(() =>
    ddb.send(new ListTagsOfResourceCommand({
      ResourceArn: 'arn:aws:dynamodb:us-east-1:000000000000:table/probe',
    })))

  const tableName = uniqueTableName('tags_limit')

  afterAll(async () => {
    await deleteTable(tableName)
  })

  // Made by the first test that asks, as the table for the refusals above is.
  let shared: Promise<string> | undefined
  const sharedTableArn = (): Promise<string> => (shared ??= createTaggableTable(tableName))

  const list = async (arn: string): Promise<Tag[]> =>
    byKey((await ddb.send(new ListTagsOfResourceCommand({ ResourceArn: arn }))).Tags ?? [])

  /** Add filler tags until the table holds this many, and answer with what it then lists. */
  async function holding(arn: string, count: number): Promise<Tag[]> {
    const held = await list(arn)
    if (held.length < count) {
      await tagOnceIdle(arn, numbered(`fill${held.length}_`, count - held.length))
    }
    return byKey((await waitForTagCount(arn, count)).Tags)
  }

  // ported from aws-emulator-evaluation-suite: dynamodb/tag-resource-exceeds-tag-limit-rejected
  it('refuses 51 tags in one call and applies none of them', { timeout: 90_000 }, async () => {
    const arn = await sharedTableArn()
    const held = await holding(arn, 1)

    await expectDynamoError(
      () => tagOnceIdle(arn, numbered('k', 51)),
      'ValidationException',
      exactly(TOO_MANY_TAGS),
    )
    expect(await list(arn)).toEqual(held)
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/tag-resource-aws-prefixed-key-rejected-and-its-companion-key-not-applied
  it('refuses a key starting aws: with the key sent beside it, which is then accepted alone', { timeout: 90_000 }, async () => {
    const arn = await sharedTableArn()
    const held = await holding(arn, 1)
    const stage = { Key: 'stage', Value: 'test' }

    await expectDynamoError(
      () => tagOnceIdle(arn, [{ Key: 'aws:reserved', Value: 'lab' }, stage]),
      'ValidationException',
      exactly(reservedKey('aws:reserved')),
    )
    expect(await list(arn)).toEqual(held)

    await tagOnceIdle(arn, [stage])
    const after = await waitForTagCount(arn, held.length + 1)
    expect(byKey(after.Tags)).toEqual(byKey([...held, stage]))
  })

  it('refuses 30 more tags on a table that holds 30, and keeps the 30', { timeout: 90_000 }, async () => {
    const arn = await sharedTableArn()
    const held = await holding(arn, 30)

    await expectDynamoError(
      () => tagOnceIdle(arn, numbered('more', 30)),
      'ValidationException',
      exactly(TOO_MANY_TAGS),
    )
    expect(await list(arn)).toEqual(held)
  })

  // 30 held and 30 sent, as in the refusal above, but 10 of the 30 sent are
  // keys the table holds: 50 keys once applied, which is within the limit.
  it('accepts 30 tags on a table that holds 30 when 10 of them are keys it holds', { timeout: 90_000 }, async () => {
    const arn = await sharedTableArn()
    const held = await holding(arn, 30)
    const again = held.slice(0, 10).map(({ Key }) => ({ Key, Value: 'again' }))

    await tagOnceIdle(arn, [...again, ...numbered('new', 20)])

    const after = byKey((await waitForTagCount(arn, 50)).Tags)
    expect(after).toEqual(byKey([...again, ...held.slice(10), ...numbered('new', 20)]))
  })

  it('refuses one more key on a table that holds 50', { timeout: 90_000 }, async () => {
    const arn = await sharedTableArn()
    const held = await holding(arn, 50)

    await expectDynamoError(
      () => tagOnceIdle(arn, [{ Key: 'one-more', Value: 'x' }]),
      'ValidationException',
      exactly(TOO_MANY_TAGS),
    )
    expect(await list(arn)).toEqual(held)
  })
})
