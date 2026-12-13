import {
  CreateTableCommand,
  DescribeTableCommand,
  PutResourcePolicyCommand,
  GetResourcePolicyCommand,
  DeleteResourcePolicyCommand,
  DynamoDBServiceException,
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

// Resource-based policies on a table. The principal account ID is derived from
// the table ARN at runtime (never hardcoded); the widened account-ID guard
// sanitises any ARN/principal that reaches a result file.

describe('Resource policies — Put/Get/Delete', { tags: ['resource-policy', 'control-plane', 'cloud-only'] }, () => {
  const table = uniqueTableName('respolicy')
  let arn = ''
  let supported = true

  function policyFor(resourceArn: string, action = 'dynamodb:GetItem'): string {
    const account = resourceArn.split(':')[4]
    return JSON.stringify({
      Version: '2012-10-17',
      Statement: [
        {
          Sid: 'conformance',
          Effect: 'Allow',
          Principal: { AWS: `arn:aws:iam::${account}:root` },
          Action: action,
          Resource: resourceArn,
        },
      ],
    })
  }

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
    arn = (await ddb.send(new DescribeTableCommand({ TableName: table }))).Table!.TableArn!
    try {
      await ddb.send(new GetResourcePolicyCommand({ ResourceArn: arn }))
    } catch (e) {
      // PolicyNotFoundException means the operation is supported (no policy yet).
      if (isUnsupportedFault(e)) supported = false
    }
  }, 120_000)

  afterAll(async () => {
    await deleteTable(table) // deleting the table removes any attached policy
  })

  it('GetResourcePolicy on a table with no policy throws PolicyNotFoundException', async ({ skip }) => {
    if (!supported) return skip()
    try {
      await ddb.send(new GetResourcePolicyCommand({ ResourceArn: arn }))
      expect.unreachable('should have thrown')
    } catch (e: unknown) {
      expect(e).toBeInstanceOf(DynamoDBServiceException)
      expect((e as DynamoDBServiceException).name).toBe('PolicyNotFoundException')
    }
  })

  // Resource policies are eventually consistent (poll rather than read once) and
  // their writes are throttled to roughly once per several seconds (retry).
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

  async function retryOnThrottle<T>(fn: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await fn()
      } catch (e: unknown) {
        if (e instanceof DynamoDBServiceException && attempt < 3) {
          // Resource-policy writes are throttled to roughly once per several
          // seconds (ThrottlingException). A freshly written policy also leaves
          // the table briefly "pending previous resource-based policy update",
          // so a follow-up Put/Delete races against it (ResourceInUseException).
          // Retry both with bounded backoff; let every other fault surface.
          if (e.name === 'ThrottlingException') {
            await sleep(16_000)
            continue
          }
          if (
            e.name === 'ResourceInUseException' &&
            /pending previous resource-based policy update/i.test(e.message)
          ) {
            await sleep(4_000)
            continue
          }
        }
        throw e
      }
    }
  }

  async function waitForPolicyPresent(timeoutMs = 30_000) {
    const start = Date.now()
    for (;;) {
      try {
        return await ddb.send(new GetResourcePolicyCommand({ ResourceArn: arn }))
      } catch (e: unknown) {
        const stillMissing =
          e instanceof DynamoDBServiceException && e.name === 'PolicyNotFoundException'
        if (stillMissing && Date.now() - start < timeoutMs) {
          await sleep(1000)
          continue
        }
        throw e
      }
    }
  }

  async function waitForPolicyAbsent(timeoutMs = 30_000) {
    const start = Date.now()
    for (;;) {
      try {
        await ddb.send(new GetResourcePolicyCommand({ ResourceArn: arn }))
      } catch (e: unknown) {
        if (e instanceof DynamoDBServiceException && e.name === 'PolicyNotFoundException') return
        throw e
      }
      if (Date.now() - start >= timeoutMs) throw new Error('policy still present after timeout')
      await sleep(1000)
    }
  }

  it('Put then Get round-trips the policy, and Delete removes it', { timeout: 60_000 }, async ({ skip }) => {
    if (!supported) return skip()
    const put = await retryOnThrottle(() =>
      ddb.send(new PutResourcePolicyCommand({ ResourceArn: arn, Policy: policyFor(arn) })),
    )
    expect(put.RevisionId).toBeTruthy()

    const got = await waitForPolicyPresent()
    expect(got.Policy).toBeTruthy()
    expect(got.RevisionId).toBe(put.RevisionId)

    await retryOnThrottle(() =>
      ddb.send(new DeleteResourcePolicyCommand({ ResourceArn: arn })),
    )
    await waitForPolicyAbsent()
  })

  // ── Revisions and ExpectedRevisionId ──────────────────────────────────────
  //
  // Every PutResourcePolicy that changes the document returns a new RevisionId.
  // ExpectedRevisionId makes a Put or Delete conditional on the revision
  // attached, and the reserved value NO_POLICY stands for "nothing attached".
  // A condition that does not hold is refused with PolicyNotFoundException,
  // whether or not a policy exists, and the message says what was found.

  /**
   * Leave the table with no policy, whatever an earlier test attached.
   *
   * A delete is applied a few seconds after it is accepted. Until then
   * GetResourcePolicy already reports no policy, while a conditional write and
   * a repeat delete still find the deleted revision. So wait for a delete
   * conditional on NO_POLICY to be let through, which changes nothing. If it
   * never is, carry on and let the test's own assertion judge the answer.
   */
  async function startWithNoPolicy() {
    await retryOnThrottle(() => ddb.send(new DeleteResourcePolicyCommand({ ResourceArn: arn })))
    await waitForPolicyAbsent()
    const start = Date.now()
    while (Date.now() - start < 30_000) {
      try {
        await retryOnThrottle(() =>
          ddb.send(new DeleteResourcePolicyCommand({ ResourceArn: arn, ExpectedRevisionId: 'NO_POLICY' })),
        )
        return
      } catch (e: unknown) {
        if (!(e instanceof DynamoDBServiceException && e.name === 'PolicyNotFoundException')) return
      }
      await sleep(1000)
    }
  }

  /**
   * Read the policy once GetResourcePolicy reports the given revision. Reads
   * lag writes, so the first answer can still be the previous revision. When
   * the revision never appears the last answer is returned, so the caller's
   * assertion fails on what the target said.
   */
  async function policyAtRevision(revisionId: string | undefined, timeoutMs = 30_000) {
    const start = Date.now()
    for (;;) {
      const expired = Date.now() - start >= timeoutMs
      try {
        const got = await ddb.send(new GetResourcePolicyCommand({ ResourceArn: arn }))
        if (got.RevisionId === revisionId || expired) return got
      } catch (e: unknown) {
        const missing =
          e instanceof DynamoDBServiceException && e.name === 'PolicyNotFoundException'
        if (!missing || expired) throw e
      }
      await sleep(1000)
    }
  }

  /** Leave the table with a policy attached and return it as GetResourcePolicy reports it. */
  async function startWithPolicy() {
    try {
      return await ddb.send(new GetResourcePolicyCommand({ ResourceArn: arn }))
    } catch (e: unknown) {
      if (!(e instanceof DynamoDBServiceException && e.name === 'PolicyNotFoundException')) throw e
    }
    const put = await retryOnThrottle(() =>
      ddb.send(new PutResourcePolicyCommand({ ResourceArn: arn, Policy: policyFor(arn) })),
    )
    return policyAtRevision(put.RevisionId)
  }

  /** A policy that differs from the one attached, so putting it is a change. */
  function policyOtherThan(current: string | undefined): string {
    const action = JSON.parse(current ?? '{}').Statement?.[0]?.Action
    return policyFor(arn, action === 'dynamodb:GetItem' ? 'dynamodb:DescribeTable' : 'dynamodb:GetItem')
  }

  const notFound = () => `Resource-based policy not found for the provided ResourceArn: ${arn}`
  const noPolicyFor = (revisionId: string) =>
    'Resource-based policy not found for the provided ResourceArn: Requested update for policy ' +
    `with revision id ${revisionId}, but table ${table} has no associated policy.`
  const revisionIs = (expected: string, current: string | undefined) =>
    'Resource-based policy not found for the provided ResourceArn: Requested update for policy ' +
    `with revision id ${expected}, but the policy associated to target table ${table} has ` +
    `revision id ${current}.`
  // NO_POLICY against a table that has a policy is mid-rollout. Since
  // 2026-12-13 a request in any region can get either the sentence above or
  // "Requested policy update expecting none to be present for table T, but a
  // policy exists with revision id R.", so until the regions settle this checks
  // what both share: the prefix, the table, and its current revision id.
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const noPolicyRefused = (current: string | undefined) =>
    new RegExp(
      `^Resource-based policy not found for the provided ResourceArn: .*\\b${escape(table)}\\b.*revision id ${escape(String(current))}\\.$`,
    )

  // ported from aws-emulator-evaluation-suite: dynamodb/get-resource-policy-not-found-rejected
  it('GetResourcePolicy on a table with no policy names the table ARN in its message', { timeout: 60_000 }, async ({ skip }) => {
    if (!supported) return skip()
    await startWithNoPolicy()
    await expectDynamoError(
      () => ddb.send(new GetResourcePolicyCommand({ ResourceArn: arn })),
      'PolicyNotFoundException',
      notFound(),
    )
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/resource-policy-delete-nonexistent-is-noop
  it('DeleteResourcePolicy on a table with no policy succeeds and returns no RevisionId', { timeout: 60_000 }, async ({ skip }) => {
    if (!supported) return skip()
    await startWithNoPolicy()
    const plain = await retryOnThrottle(() =>
      ddb.send(new DeleteResourcePolicyCommand({ ResourceArn: arn })),
    )
    expect(plain.RevisionId).toBeUndefined()
    // NO_POLICY is the one ExpectedRevisionId that holds when nothing is attached.
    const conditional = await retryOnThrottle(() =>
      ddb.send(new DeleteResourcePolicyCommand({ ResourceArn: arn, ExpectedRevisionId: 'NO_POLICY' })),
    )
    expect(conditional.RevisionId).toBeUndefined()
    await expectDynamoError(
      () => ddb.send(new GetResourcePolicyCommand({ ResourceArn: arn })),
      'PolicyNotFoundException',
      notFound(),
    )
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/delete-resource-policy-idempotent
  it('a Put or Delete expecting a revision on a table with no policy throws PolicyNotFoundException', { timeout: 60_000 }, async ({ skip }) => {
    if (!supported) return skip()
    await startWithNoPolicy()
    await expectDynamoError(
      () =>
        retryOnThrottle(() =>
          ddb.send(new DeleteResourcePolicyCommand({ ResourceArn: arn, ExpectedRevisionId: '1700000000000' })),
        ),
      'PolicyNotFoundException',
      noPolicyFor('1700000000000'),
    )
    await expectDynamoError(
      () =>
        retryOnThrottle(() =>
          ddb.send(
            new PutResourcePolicyCommand({
              ResourceArn: arn,
              Policy: policyFor(arn),
              ExpectedRevisionId: '1700000000000',
            }),
          ),
        ),
      'PolicyNotFoundException',
      noPolicyFor('1700000000000'),
    )
    // The refused Put attached nothing.
    await expectDynamoError(
      () => ddb.send(new GetResourcePolicyCommand({ ResourceArn: arn })),
      'PolicyNotFoundException',
    )
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/resource-policy-put-get-delete-lifecycle
  it('PutResourcePolicy with ExpectedRevisionId NO_POLICY attaches a policy, and Get returns its statement', { timeout: 90_000 }, async ({ skip }) => {
    if (!supported) return skip()
    await startWithNoPolicy()
    const policy = policyFor(arn)
    const put = await retryOnThrottle(() =>
      ddb.send(
        new PutResourcePolicyCommand({ ResourceArn: arn, Policy: policy, ExpectedRevisionId: 'NO_POLICY' }),
      ),
    )
    expect(put.RevisionId).toBeTruthy()

    const got = await policyAtRevision(put.RevisionId)
    expect(got.RevisionId).toBe(put.RevisionId)
    expect(JSON.parse(got.Policy!)).toEqual(JSON.parse(policy))
  })

  it('ExpectedRevisionId NO_POLICY is refused on Put and Delete once a policy is attached', { timeout: 90_000 }, async ({ skip }) => {
    if (!supported) return skip()
    const attached = await startWithPolicy()
    await expectDynamoError(
      () =>
        retryOnThrottle(() =>
          ddb.send(
            new PutResourcePolicyCommand({
              ResourceArn: arn,
              Policy: policyOtherThan(attached.Policy),
              ExpectedRevisionId: 'NO_POLICY',
            }),
          ),
        ),
      'PolicyNotFoundException',
      noPolicyRefused(attached.RevisionId),
    )
    await expectDynamoError(
      () =>
        retryOnThrottle(() =>
          ddb.send(new DeleteResourcePolicyCommand({ ResourceArn: arn, ExpectedRevisionId: 'NO_POLICY' })),
        ),
      'PolicyNotFoundException',
      noPolicyRefused(attached.RevisionId),
    )
    const after = await ddb.send(new GetResourcePolicyCommand({ ResourceArn: arn }))
    expect(after.RevisionId).toBe(attached.RevisionId)
    expect(after.Policy).toBe(attached.Policy)
  })

  // The stored document is not the text that was sent. It comes back with no
  // whitespace, with the keys of the document and of each statement in a fixed
  // order, and with a one-element Action array as a plain string.
  it('GetResourcePolicy returns the document compact, with keys in a fixed order', { timeout: 90_000 }, async ({ skip }) => {
    if (!supported) return skip()
    await startWithPolicy()
    const principal = { AWS: `arn:aws:iam::${arn.split(':')[4]}:root` }
    const sent = JSON.stringify(
      {
        Statement: [
          { Resource: arn, Action: ['dynamodb:Query'], Principal: principal, Effect: 'Allow', Sid: 'conformance' },
        ],
        Version: '2012-10-17',
      },
      null,
      2,
    )
    const put = await retryOnThrottle(() =>
      ddb.send(new PutResourcePolicyCommand({ ResourceArn: arn, Policy: sent })),
    )
    const got = await policyAtRevision(put.RevisionId)
    expect(got.Policy).toBe(
      JSON.stringify({
        Version: '2012-10-17',
        Statement: [
          { Sid: 'conformance', Effect: 'Allow', Principal: principal, Action: 'dynamodb:Query', Resource: arn },
        ],
      }),
    )
  })

  it('putting the attached document again returns the same RevisionId', { timeout: 90_000 }, async ({ skip }) => {
    if (!supported) return skip()
    const attached = await startWithPolicy()
    const again = await retryOnThrottle(() =>
      ddb.send(new PutResourcePolicyCommand({ ResourceArn: arn, Policy: attached.Policy })),
    )
    expect(again.RevisionId).toBe(attached.RevisionId)
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/resource-policy-lifecycle
  it('a second PutResourcePolicy returns a new RevisionId, and Get reports the new document', { timeout: 90_000 }, async ({ skip }) => {
    if (!supported) return skip()
    const first = await startWithPolicy()
    const replacement = policyOtherThan(first.Policy)
    const second = await retryOnThrottle(() =>
      ddb.send(new PutResourcePolicyCommand({ ResourceArn: arn, Policy: replacement })),
    )
    expect(second.RevisionId).toBeTruthy()
    expect(second.RevisionId).not.toBe(first.RevisionId)

    const got = await policyAtRevision(second.RevisionId)
    expect(got.RevisionId).toBe(second.RevisionId)
    expect(JSON.parse(got.Policy!)).toEqual(JSON.parse(replacement))
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/put-resource-policy-revision-id-conflict-rejected
  it('PutResourcePolicy with a replaced revision throws PolicyNotFoundException and keeps the current policy', { timeout: 90_000 }, async ({ skip }) => {
    if (!supported) return skip()
    const stale = await startWithPolicy()
    const current = await retryOnThrottle(() =>
      ddb.send(new PutResourcePolicyCommand({ ResourceArn: arn, Policy: policyOtherThan(stale.Policy) })),
    )
    const attached = await policyAtRevision(current.RevisionId)

    await expectDynamoError(
      () =>
        retryOnThrottle(() =>
          ddb.send(
            new PutResourcePolicyCommand({
              ResourceArn: arn,
              Policy: stale.Policy,
              ExpectedRevisionId: stale.RevisionId,
            }),
          ),
        ),
      'PolicyNotFoundException',
      revisionIs(stale.RevisionId!, current.RevisionId),
    )
    const after = await ddb.send(new GetResourcePolicyCommand({ ResourceArn: arn }))
    expect(after.RevisionId).toBe(current.RevisionId)
    expect(after.Policy).toBe(attached.Policy)
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/resource-policy-revision-mismatch
  it('PutResourcePolicy with the current revision replaces the policy', { timeout: 90_000 }, async ({ skip }) => {
    if (!supported) return skip()
    const attached = await startWithPolicy()
    const replacement = policyOtherThan(attached.Policy)
    const put = await retryOnThrottle(() =>
      ddb.send(
        new PutResourcePolicyCommand({
          ResourceArn: arn,
          Policy: replacement,
          ExpectedRevisionId: attached.RevisionId,
        }),
      ),
    )
    expect(put.RevisionId).toBeTruthy()
    expect(put.RevisionId).not.toBe(attached.RevisionId)

    const got = await policyAtRevision(put.RevisionId)
    expect(got.RevisionId).toBe(put.RevisionId)
    expect(JSON.parse(got.Policy!)).toEqual(JSON.parse(replacement))
  })

  it('DeleteResourcePolicy with a revision that is not attached throws PolicyNotFoundException and keeps the policy', { timeout: 90_000 }, async ({ skip }) => {
    if (!supported) return skip()
    const attached = await startWithPolicy()
    await expectDynamoError(
      () =>
        retryOnThrottle(() =>
          ddb.send(new DeleteResourcePolicyCommand({ ResourceArn: arn, ExpectedRevisionId: '1700000000000' })),
        ),
      'PolicyNotFoundException',
      revisionIs('1700000000000', attached.RevisionId),
    )
    const after = await ddb.send(new GetResourcePolicyCommand({ ResourceArn: arn }))
    expect(after.RevisionId).toBe(attached.RevisionId)
  })

  // ── Size limit ────────────────────────────────────────────────────────────
  //
  // A policy document may be at most 20480 bytes. The count is taken on the
  // document as sent, so whitespace that is not stored still counts. The
  // padding below goes in the Sid, which must stay alphanumeric.

  function policyOfSize(bytes: number): string {
    const withSid = (sid: string) =>
      JSON.stringify({
        Version: '2012-10-17',
        Statement: [
          {
            Sid: sid,
            Effect: 'Allow',
            Principal: { AWS: `arn:aws:iam::${arn.split(':')[4]}:root` },
            Action: 'dynamodb:GetItem',
            Resource: arn,
          },
        ],
      })
    return withSid('x'.repeat(bytes - Buffer.byteLength(withSid(''))))
  }

  const tooLarge = 'One or more parameter values were invalid: Maximum policy size of 20480 bytes exceeded'

  it('PutResourcePolicy accepts a policy of exactly 20480 bytes', { timeout: 90_000 }, async ({ skip }) => {
    if (!supported) return skip()
    const policy = policyOfSize(20480)
    expect(Buffer.byteLength(policy)).toBe(20480)
    const put = await retryOnThrottle(() =>
      ddb.send(new PutResourcePolicyCommand({ ResourceArn: arn, Policy: policy })),
    )
    expect(put.RevisionId).toBeTruthy()
    const got = await policyAtRevision(put.RevisionId)
    expect(got.Policy).toHaveLength(20480)
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/put-resource-policy-oversized
  it('PutResourcePolicy rejects a policy of 20481 bytes and leaves the attached policy as it was', { timeout: 90_000 }, async ({ skip }) => {
    if (!supported) return skip()
    const attached = await startWithPolicy()
    const policy = policyOfSize(20481)
    expect(Buffer.byteLength(policy)).toBe(20481)
    await expectDynamoError(
      () =>
        retryOnThrottle(() =>
          ddb.send(new PutResourcePolicyCommand({ ResourceArn: arn, Policy: policy })),
        ),
      'ValidationException',
      tooLarge,
    )
    const after = await ddb.send(new GetResourcePolicyCommand({ ResourceArn: arn }))
    expect(after.RevisionId).toBe(attached.RevisionId)
    expect(after.Policy).toBe(attached.Policy)
  })

  it('PutResourcePolicy counts whitespace towards the size limit', { timeout: 90_000 }, async ({ skip }) => {
    if (!supported) return skip()
    // A small document, padded after its opening brace to 25000 bytes as sent.
    const small = policyFor(arn)
    const padded = `{${' '.repeat(25_000 - Buffer.byteLength(small))}${small.slice(1)}`
    expect(Buffer.byteLength(padded)).toBe(25_000)
    expect(JSON.parse(padded)).toEqual(JSON.parse(small))
    await expectDynamoError(
      () =>
        retryOnThrottle(() =>
          ddb.send(new PutResourcePolicyCommand({ ResourceArn: arn, Policy: padded })),
        ),
      'ValidationException',
      tooLarge,
    )
  })

  // Last, because it ends with no policy attached.
  it('DeleteResourcePolicy with the current revision removes the policy and returns that RevisionId', { timeout: 90_000 }, async ({ skip }) => {
    if (!supported) return skip()
    const attached = await startWithPolicy()
    const res = await retryOnThrottle(() =>
      ddb.send(
        new DeleteResourcePolicyCommand({ ResourceArn: arn, ExpectedRevisionId: attached.RevisionId }),
      ),
    )
    expect(res.RevisionId).toBe(attached.RevisionId)
    await waitForPolicyAbsent()
  })
})

// The ResourceArn has to start with `arn:`, name a DynamoDB resource, and name
// a table that exists. Each of those fails with its own error, and none of
// them is the PolicyNotFoundException a table without a policy gets.
describe('Resource policies — validation', { tags: ['resource-policy', 'control-plane', 'cloud-only', 'negative-path'] }, () => {
  // A well-formed ARN for a table the target cannot own is refused by an
  // implementing target, and the call reads nothing.
  skipUnlessSupported(() =>
    ddb.send(new GetResourcePolicyCommand({
      ResourceArn: 'arn:aws:dynamodb:us-east-1:000000000000:table/probe',
    })))

  const table = uniqueTableName('respolicy_val')
  const absent = absentTableName('respolicy_absent')
  // Taken from a real table's ARN, so the partition, region and account are
  // the caller's own and the request reaches DynamoDB's own checks.
  let arn = ''
  let absentArn = ''
  let iamArn = ''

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
    arn = (await ddb.send(new DescribeTableCommand({ TableName: table }))).Table!.TableArn!
    absentArn = `${arn.slice(0, arn.lastIndexOf('/') + 1)}${absent}`
    const [, partition, , , account] = arn.split(':')
    iamArn = `arn:${partition}:iam::${account}:role/not-a-dynamodb-resource`
  }, 120_000)

  afterAll(async () => {
    await deleteTable(table)
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/get-resource-policy-malformed-arn-rejected
  it('Get, Put and Delete for a table that does not exist throw ResourceNotFoundException', async () => {
    const tableNotFound = `Requested resource not found: Table: ${absent} not found`
    const policy = JSON.stringify({
      Version: '2012-10-17',
      Statement: [
        {
          Sid: 'conformance',
          Effect: 'Allow',
          Principal: { AWS: `arn:aws:iam::${arn.split(':')[4]}:root` },
          Action: 'dynamodb:GetItem',
          Resource: absentArn,
        },
      ],
    })
    await expectDynamoError(
      () => ddb.send(new GetResourcePolicyCommand({ ResourceArn: absentArn })),
      'ResourceNotFoundException',
      tableNotFound,
    )
    await expectDynamoError(
      () => ddb.send(new PutResourcePolicyCommand({ ResourceArn: absentArn, Policy: policy })),
      'ResourceNotFoundException',
      tableNotFound,
    )
    await expectDynamoError(
      () => ddb.send(new DeleteResourcePolicyCommand({ ResourceArn: absentArn })),
      'ResourceNotFoundException',
      tableNotFound,
    )
  })

  it('GetResourcePolicy rejects a ResourceArn that is not an ARN', async () => {
    await expectDynamoError(
      () => ddb.send(new GetResourcePolicyCommand({ ResourceArn: 'not-a-valid-arn' })),
      'ValidationException',
      "One or more parameter values were invalid: ARNs must start with 'arn:': not-a-valid-arn",
    )
  })

  it('GetResourcePolicy rejects the ARN of another service', async () => {
    await expectDynamoError(
      () => ddb.send(new GetResourcePolicyCommand({ ResourceArn: iamArn })),
      'ValidationException',
      `One or more parameter values were invalid: Invalid resource Arn: ${iamArn}`,
    )
  })
})
