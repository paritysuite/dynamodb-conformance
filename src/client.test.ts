import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { readFileSync } from 'node:fs'
import { DynamoDBClient, ListTablesCommand } from '@aws-sdk/client-dynamodb'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { REQUEST_TIMEOUT_MS, requestHandlerConfig, retryConfig } from './client.js'
import { indeterminateFrom } from './indeterminate.js'

// A target that accepts the connection and never answers. Without a request
// timeout the SDK waits on it forever, and in a provisioning hook that wait is
// ended by Vitest's hookTimeout rather than by an error src/setup.ts can
// classify.
let server: Server
let endpoint: string

beforeAll(async () => {
  server = createServer((req) => {
    req.resume()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(async () => {
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
})

describe('the suite client bounds a request that never gets an answer', () => {
  it('gives up on a hung response with an error classified as no answer', async () => {
    // The suite's own handler options, with only the duration shortened so the
    // test is quick. One attempt, so the retry policy does not multiply it.
    const client = new DynamoDBClient({
      endpoint,
      region: 'us-east-1',
      credentials: { accessKeyId: 'a', secretAccessKey: 'b' },
      maxAttempts: 1,
      requestHandler: { ...requestHandlerConfig, requestTimeout: 200 },
    })
    try {
      const err = await client.send(new ListTablesCommand({})).then(
        () => null,
        (e: unknown) => e,
      )
      expect(err, 'the request resolved against a server that never answers').not.toBeNull()
      expect(indeterminateFrom(err)?.reason).toBe('transport')
    } finally {
      client.destroy()
    }
  }, 5_000)

  it('gives up, across every retry, well inside the provisioning hook timeout', () => {
    // Read from vitest.config.ts rather than restated, so raising the timeout
    // here or lowering the hook timeout there cannot drift apart unnoticed.
    const config = readFileSync('vitest.config.ts', 'utf8')
    const match = /hookTimeout:\s*([\d_]+)/.exec(config)
    expect(match, 'vitest.config.ts no longer sets hookTimeout').not.toBeNull()
    const hookTimeoutMs = Number(match![1].replaceAll('_', ''))

    // The connection and request timers start together when an attempt is
    // issued, so the request timeout is the whole per-attempt bound.
    const worstCaseMs = retryConfig.maxAttempts * REQUEST_TIMEOUT_MS
    expect(requestHandlerConfig.requestTimeout).toBe(REQUEST_TIMEOUT_MS)
    expect(requestHandlerConfig.connectionTimeout).toBeLessThan(REQUEST_TIMEOUT_MS)
    expect(REQUEST_TIMEOUT_MS).toBeGreaterThan(0)
    // Half the hook, so a hang late in provisioning still surfaces as an error.
    expect(worstCaseMs).toBeLessThanOrEqual(hookTimeoutMs / 2)
  })
})
