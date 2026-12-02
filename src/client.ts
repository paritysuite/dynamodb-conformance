import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBStreamsClient } from '@aws-sdk/client-dynamodb-streams'
import { commonConfig } from './aws-config.js'

// DynamoDBDocumentClient is deliberately excluded.
// Raw AttributeValue maps test DynamoDB's type system more precisely.

// Retry policy, declared rather than inherited. These are the SDK v3 defaults
// (standard mode, three attempts), pinned in code because the suite's result
// classification depends on them: a throttle or transient 5xx that reaches a
// caller has by definition survived this policy, which is what lets
// src/indeterminate.ts treat it as a failed observation rather than an answer.
export const retryConfig = {
  maxAttempts: 3,
  retryMode: 'standard',
} as const

// Connect timeout, pinned for the same reason as the retry policy and left
// unset by the SDK: @smithy/node-http-handler applies no connectionTimeout of
// its own, so establishing a TCP connection is bounded only by the kernel,
// which gives up on an unroutable address after roughly two minutes. Both
// outcomes classify as `transport` either way, so this changes how long a
// failed observation takes to reach that verdict, never what the verdict is.
export const CONNECTION_TIMEOUT_MS = 5_000

// Request timeout: how long one attempt may take from the moment the handler
// issues the request (connecting included) until the response headers arrive.
// The SDK sets none, so a target that accepts the connection and never answers
// holds the call open indefinitely. In a test file's provisioning hook that
// runs into Vitest's 180-second hookTimeout, and Vitest rejects the hook from
// outside the callback, so src/setup.ts never sees an error to classify and the
// file's tests come out as plain skips rather than no-answers. Bounded here,
// the hang surfaces as the SDK's TimeoutError (code ETIMEDOUT), which
// src/indeterminate.ts reads as `transport`.
//
// Why 30 seconds. It bounds a single HTTP request, not an operation: every
// long wait in the suite (a table or index reaching ACTIVE, a GSI backfill, an
// import, a vector index) is a loop of short DescribeTable-style polls, and
// CreateTable, DeleteTable, ImportTable and the backup and export calls return
// once the work is accepted. Most targets answer any single request in well
// under a second, but the slowest committed result has a CreateTable that took
// over 11 seconds to come back, so the bound sits well clear of that. It is
// also the test timeout, so no request in a test body could use more anyway.
// The SDK retries a TimeoutError, so a hung call gives up after maxAttempts
// attempts: about 90 seconds, half the hook timeout.
//
// throwOnRequestTimeout is what makes the timeout fire. Without it the handler
// only logs a warning when the time is up and goes on waiting.
//
// The timer stops once the response headers arrive, so a response that starts
// and then stalls mid-body is not bounded by this.
export const REQUEST_TIMEOUT_MS = 30_000

export const requestHandlerConfig = {
  connectionTimeout: CONNECTION_TIMEOUT_MS,
  requestTimeout: REQUEST_TIMEOUT_MS,
  throwOnRequestTimeout: true,
} as const

const httpConfig = { requestHandler: requestHandlerConfig } as const

/** Low-level DynamoDB client */
export const ddb = new DynamoDBClient({ ...commonConfig, ...retryConfig, ...httpConfig })

/** DynamoDB Streams client */
export const ddbStreams = new DynamoDBStreamsClient({ ...commonConfig, ...retryConfig, ...httpConfig })
