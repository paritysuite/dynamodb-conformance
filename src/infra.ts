// Provisioning and teardown helpers for the control-plane operations that
// depend on real cloud infrastructure (S3 export/import, Kinesis streaming
// destinations, multi-region replicas), plus a support probe that classifies
// "operation not implemented" so dependent tests skip on emulators that lack
// the operation.
//
// Every `with*` helper guarantees teardown in a `finally`, so no billable
// resource is left behind. Teardown is idempotent and swallows not-found, the
// same posture as `deleteTable` in helpers.ts.
//
// NOTE: these helpers are typed against the SDK but their behaviour against real
// AWS is verified by the control-plane characterisation tests, which are the
// first thing to exercise them. Until those run, treat the AWS-specific details
// (S3 bucket location constraint, Kinesis wait timing, the probe fault
// classifier) as provisional.

import {
  DynamoDBClient,
  CreateTableCommand,
  DeleteTableCommand,
  DescribeTableCommand,
  UpdateContinuousBackupsCommand,
  ResourceNotFoundException,
  TransactGetItemsCommand,
  TransactWriteItemsCommand,
  type CreateTableCommandInput,
  type TransactGetItemsCommandInput,
  type TransactWriteItemsCommandInput,
} from '@aws-sdk/client-dynamodb'
import {
  CreateBucketCommand,
  DeleteBucketCommand,
  DeleteObjectsCommand,
  ListObjectsV2Command,
  type CreateBucketCommandInput,
  type BucketLocationConstraint,
} from '@aws-sdk/client-s3'
import {
  CreateStreamCommand,
  DeleteStreamCommand,
  DescribeStreamSummaryCommand,
  waitUntilStreamExists,
} from '@aws-sdk/client-kinesis'
import { s3, kinesis } from './aws-aux.js'
import { isEmulator, region } from './aws-config.js'
import { ddb } from './client.js'
import { absentTableName } from './helpers.js'
import { IndeterminateError } from './indeterminate.js'
import { isUnsupportedFault } from './unsupported.js'
import { skipUnlessProbe } from './probe.js'
import { ceilingsFor } from './regions.js'

let resourceCounter = 0
function uniqueName(base: string): string {
  return `conformance-${base}-${Date.now()}-${resourceCounter++}`
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

// ── Control-plane support probe ───────────────────────────────────────────

/**
 * Classify an error as "the target does not implement this operation". A real
 * error (validation, not-found, access-denied) means the operation *is*
 * implemented and the test should assert, not skip. The characterisation tests
 * refine the exact fault shapes each target uses.
 *
 * Defined in src/unsupported.ts and re-exported here, because indeterminate.ts
 * needs the same predicate and cannot import this module (this one imports it).
 * Re-exported rather than moved so the many tests importing it from here keep
 * working.
 */
export { isUnsupportedFault }

/**
 * Probe whether the target implements a control-plane operation, in a single
 * attempt. Returns true if the call succeeds or fails with a real error; false
 * only if the target signals the operation is unimplemented.
 *
 * Kept for probes made inside a test, where the test then skips itself. A
 * probe that gates a whole block goes through src/probe.ts instead, which also
 * reads a server fault on two attempts against an emulator as "not
 * implemented" and marks the tests it skips for that reason.
 */
export async function supportsControlPlaneOp(
  fn: () => Promise<unknown>,
): Promise<boolean> {
  try {
    await fn()
    return true
  } catch (e) {
    return !isUnsupportedFault(e)
  }
}

/**
 * Register the feature-probe skip pattern for the enclosing describe block:
 * run `probe` once in `beforeAll`, and if the target says it does not
 * implement the operation, skip every test in the block.
 *
 * The pattern is the same one written out by hand in the PartiQL and account
 * suites; this exists because the transaction, tag and TTL suites need it
 * across a dozen describe blocks and the hook pair is identical in each. A
 * probe must be side-effect free and must distinguish "unimplemented" from
 * "implemented and rejecting", so prefer a read, or a well-formed write the
 * target is bound to reject (a transaction against a table that does not
 * exist, a well-formed ARN for a resource the target can't own). A malformed
 * request is a poor probe: a target that implements the operation but crashes
 * on the bad input would be read as not implementing it.
 *
 * The PartiQL probes call `probeSupport` themselves with their own decline
 * rule, `declinesPartiql`, because most of them seed data in the same hook.
 * The account and control-plane suites keep a bespoke probe on purpose: they
 * bundle it into a `beforeAll` that also provisions state or keeps the
 * probe's return value for the tests. Those keep a single attempt and are
 * named, with the reason, in scripts/lib/probe-sites.mjs.
 *
 * Support is decided by `probeSupport` (src/probe.ts), so a real error - a
 * validation rejection, a not-found - counts as implemented and the block
 * runs. Only an unsupported fault skips, or, against an emulator, a server
 * fault on two attempts. That way a probe cannot quietly skip a block just
 * because the target disliked the arguments.
 */
export function skipUnlessSupported(probe: () => Promise<unknown>): void {
  skipUnlessProbe(probe)
}

// ── Transaction probes ──────────────────────────────────────────────────────
//
// Well-formed requests against a table that does not exist. A target that
// implements the operation answers with a 4xx (ResourceNotFoundException,
// ValidationException or TransactionCanceledException, depending on the
// target), which the probe reads as supported. Nothing is written, because
// the table is not there. An empty TransactItems would also be rejected, but
// it is malformed input, and a target that crashes on it would be skipped
// rather than failed.

const TRANSACT_PROBE_TABLE = 'transact_probe_absent'

/** TransactGetItems input for a capability probe: one Get on a missing table. */
export function transactGetProbeInput(): TransactGetItemsCommandInput {
  return {
    TransactItems: [{ Get: { TableName: absentTableName(TRANSACT_PROBE_TABLE), Key: { pk: { S: 'probe' } } } }],
  }
}

/** TransactWriteItems input for a capability probe: one ConditionCheck on a
 * missing table, which writes nothing whatever the answer. */
export function transactWriteProbeInput(): TransactWriteItemsCommandInput {
  return {
    TransactItems: [
      {
        ConditionCheck: {
          TableName: absentTableName(TRANSACT_PROBE_TABLE),
          Key: { pk: { S: 'probe' } },
          ConditionExpression: 'attribute_exists(pk)',
        },
      },
    ],
  }
}

interface ProbeClient {
  send: (command: TransactGetItemsCommand | TransactWriteItemsCommand) => Promise<unknown>
}

/** Probe TransactGetItems. Pass to skipUnlessSupported or probeSupport. */
export function probeTransactGet(client: ProbeClient = ddb): Promise<unknown> {
  return client.send(new TransactGetItemsCommand(transactGetProbeInput()))
}

/** Probe TransactWriteItems. Pass to skipUnlessSupported or probeSupport. */
export function probeTransactWrite(client: ProbeClient = ddb): Promise<unknown> {
  return client.send(new TransactWriteItemsCommand(transactWriteProbeInput()))
}

// ── S3 (export / import) ────────────────────────────────────────────────────

/** Empty and delete an S3 bucket. Idempotent; swallows errors. */
export async function emptyAndDeleteBucket(bucket: string): Promise<void> {
  try {
    let token: string | undefined
    do {
      const listed = await s3.send(
        new ListObjectsV2Command({ Bucket: bucket, ContinuationToken: token }),
      )
      const objects = (listed.Contents ?? [])
        .map((o) => o.Key)
        .filter((k): k is string => typeof k === 'string')
        .map((Key) => ({ Key }))
      if (objects.length > 0) {
        await s3.send(
          new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: objects } }),
        )
      }
      token = listed.IsTruncated ? listed.NextContinuationToken : undefined
    } while (token)
    await s3.send(new DeleteBucketCommand({ Bucket: bucket }))
  } catch {
    // Best-effort teardown.
  }
}

/**
 * Provision an S3 bucket, run `fn`, then empty and delete the bucket. Objects
 * are always removed; the bucket itself is deleted too (an empty bucket is the
 * only acceptable residue if deletion races).
 */
export async function withS3Bucket<T>(
  fn: (bucket: string) => Promise<T>,
): Promise<T> {
  const bucket = uniqueName('export').toLowerCase()
  const input: CreateBucketCommandInput = { Bucket: bucket }
  // Outside us-east-1, real S3 requires an explicit location constraint.
  if (!isEmulator && region !== 'us-east-1') {
    input.CreateBucketConfiguration = {
      LocationConstraint: region as BucketLocationConstraint,
    }
  }
  await s3.send(new CreateBucketCommand(input))
  try {
    return await fn(bucket)
  } finally {
    await emptyAndDeleteBucket(bucket)
  }
}

// ── Kinesis (streaming destination) ──────────────────────────────────────────

/**
 * Provision a single-shard Kinesis stream, wait until it is active, run `fn`
 * with the stream ARN, then delete the stream.
 */
export async function withKinesisStream<T>(
  fn: (streamArn: string, streamName: string) => Promise<T>,
): Promise<T> {
  const name = uniqueName('stream')
  await kinesis.send(new CreateStreamCommand({ StreamName: name, ShardCount: 1 }))
  await waitUntilStreamExists(
    { client: kinesis, maxWaitTime: 120 },
    { StreamName: name },
  )
  const summary = await kinesis.send(
    new DescribeStreamSummaryCommand({ StreamName: name }),
  )
  const arn = summary.StreamDescriptionSummary?.StreamARN
  if (!arn) throw new Error(`Kinesis stream ${name} has no ARN`)
  try {
    return await fn(arn, name)
  } finally {
    try {
      await kinesis.send(
        new DeleteStreamCommand({ StreamName: name, EnforceConsumerDeletion: true }),
      )
    } catch {
      // Best-effort teardown.
    }
  }
}

// ── Region-aware DynamoDB table lifecycle (global tables) ────────────────────

/** Wait until a table is ACTIVE in a specific region's client. */
export async function waitUntilActiveInRegion(
  client: DynamoDBClient,
  tableName: string,
  opts: { timeoutMs?: number; region?: string } = {},
): Promise<void> {
  // The ceiling comes from the target region's profile; the client itself
  // cannot say which region it points at synchronously, so callers name it.
  const timeoutMs = opts.timeoutMs ?? ceilingsFor(opts.region).crossRegionActiveMs
  const start = Date.now()
  let delay = 0
  while (Date.now() - start < timeoutMs) {
    const res = await client.send(new DescribeTableCommand({ TableName: tableName }))
    if (res.Table?.TableStatus === 'ACTIVE') return
    if (delay > 0) await sleep(delay)
    delay = Math.min(delay || 500, 2000)
  }
  // The ceiling expiring says nothing about what the region would eventually
  // answer; typed so it cannot be mistaken for a behavioural result.
  throw new IndeterminateError(
    'table-active-timeout',
    `Timeout waiting for table ${tableName} to become ACTIVE`,
  )
}

/** Create a table in a specific region and wait for it to become ACTIVE. */
export async function createTableInRegion(
  client: DynamoDBClient,
  input: CreateTableCommandInput,
  opts: { timeoutMs?: number; region?: string } = {},
): Promise<void> {
  await client.send(new CreateTableCommand(input))
  await waitUntilActiveInRegion(client, input.TableName!, opts)
}

/** Delete a table in a specific region. Idempotent; swallows not-found. */
export async function deleteTableInRegion(
  client: DynamoDBClient,
  tableName: string,
): Promise<void> {
  try {
    await client.send(new DeleteTableCommand({ TableName: tableName }))
  } catch (e) {
    if (e instanceof ResourceNotFoundException) return
    // Best-effort teardown for other transient states.
  }
}

// ── Point-in-time recovery teardown ──────────────────────────────────────────

/** Disable PITR on a table. Idempotent; swallows errors. */
export async function disablePitr(
  client: DynamoDBClient,
  tableName: string,
): Promise<void> {
  try {
    await client.send(
      new UpdateContinuousBackupsCommand({
        TableName: tableName,
        PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: false },
      }),
    )
  } catch {
    // Best-effort teardown.
  }
}
