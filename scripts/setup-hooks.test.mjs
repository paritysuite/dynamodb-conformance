// A real Vitest run, at small scale, through the suite's own setup file
// (src/setup.ts), to pin how a test that never started and a test that ran
// out of time reach the results file and the classifier.
//
// Vitest reports a test under a beforeAll that threw or timed out as skipped,
// not failed, and runs no beforeEach or afterEach for it. On an emulator such
// a test got no answer, so it has to carry the no-answer marker; against real
// DynamoDB it stays a skip. A test body that outlives Vitest's own time limit
// got no answer on either. The fixtures are in fixtures/unstarted/.
//
// The child run needs an endpoint for the setup file's table sweep, so a stub
// answers every request with an empty ListTables. The real-DynamoDB half
// leaves DYNAMODB_ENDPOINT unset, which is what makes it real DynamoDB to the
// suite, and points the SDK at the stub through AWS_ENDPOINT_URL_DYNAMODB.

import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { classifyResults } from './lib/classify.mjs'
import { mergeRerun, unansweredTests } from './rerun-unanswered.mjs'

const repo = fileURLToPath(new URL('..', import.meta.url))
const config = join(repo, 'scripts/fixtures/unstarted/vitest.config.mjs')
const vitestBin = join(repo, 'node_modules/vitest/vitest.mjs')

let server
let stubUrl = ''
let requests = 0
let tmp = ''

beforeAll(async () => {
  server = createServer((req, res) => {
    requests++
    req.resume()
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/x-amz-json-1.0' })
      res.end('{"TableNames":[]}')
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  stubUrl = `http://127.0.0.1:${server.address().port}`
  tmp = mkdtempSync(join(tmpdir(), 'unstarted-'))
})

afterAll(async () => {
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
  rmSync(tmp, { recursive: true, force: true })
})

/** Run the fixtures once and return the JSON report. */
async function runFixtures(name, { emulator }) {
  const results = join(tmp, `${name}.json`)
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    FIXTURE_RESULTS: results,
    CONFORMANCE_RESULTS_DIR: tmp,
    CONFORMANCE_TARGET: name,
    CONFORMANCE_TABLE_PREFIX: '_fixture_unstarted_',
    AWS_REGION: 'us-east-1',
    AWS_ACCESS_KEY_ID: 'fixture',
    AWS_SECRET_ACCESS_KEY: 'fixture',
    AWS_EC2_METADATA_DISABLED: 'true',
    AWS_CONFIG_FILE: join(tmp, 'no-config'),
    AWS_SHARED_CREDENTIALS_FILE: join(tmp, 'no-credentials'),
    ...(emulator ? { DYNAMODB_ENDPOINT: stubUrl } : { AWS_ENDPOINT_URL_DYNAMODB: stubUrl }),
  }
  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [vitestBin, 'run', '--config', config], { cwd: repo, env, stdio: 'ignore' })
    child.on('error', reject)
    // The fixtures fail on purpose, so a non-zero exit is expected.
    child.on('exit', () => resolve())
  })
  return JSON.parse(readFileSync(results, 'utf8'))
}

/** Each test's title with its verdict and, for a no-answer, its reason. */
function verdictsOf(doc) {
  const out = {}
  for (const v of classifyResults(doc)) {
    out[v.title] = v.verdict === 'indeterminate' ? `indeterminate:${v.reason?.reason}` : v.verdict
  }
  return out
}

const answered = {
  passes: 'pass',
  'fails with an answer': 'fail',
  'skips itself': 'skip',
  'declined by its probe': 'skip',
  'runs out of time': 'indeterminate:test-timeout',
  'declared skip under the throwing hook': 'skip',
}

const unstarted = [
  'first under the throwing hook',
  'second under the throwing hook',
  'first under the timed-out hook',
  'second under the timed-out hook',
  'first under the slow hook',
  'first under the file hook',
  'second under the file hook',
]

describe('a test that never started because a beforeAll failed or timed out', () => {
  it('counts as no answer on an emulator, and gets no answer again on a re-run', async () => {
    const first = await runFixtures('emulator', { emulator: true })
    const verdicts = verdictsOf(first)
    expect(Object.keys(verdicts)).toHaveLength(13)
    expect(verdicts).toEqual({
      ...answered,
      ...Object.fromEntries(unstarted.map((t) => [t, 'indeterminate:setup-failed'])),
    })

    // The same hooks fail on the re-run, so the merge reads both attempts as
    // no answer rather than letting the re-run's skip stand.
    const requested = unansweredTests(first, { cwd: repo })
    expect(requested).toHaveLength(unstarted.length + 1)
    const rerun = await runFixtures('emulator-rerun', { emulator: true })
    const merged = mergeRerun(first, rerun, { requested, cwd: repo })
    expect(merged.again).toBe(requested.length)
    const after = classifyResults(merged.doc).filter((v) => unstarted.includes(v.title))
    expect(after.map((v) => [v.title, v.verdict, Boolean(v.rerun)]).sort()).toEqual(
      unstarted.map((t) => [t, 'indeterminate', true]).sort(),
    )
  }, 60_000)

  it('stays a skip against real DynamoDB, where only a test timeout is no answer', async () => {
    const before = requests
    const doc = await runFixtures('dynamodb', { emulator: false })
    // The sweep reached the stub, so the run used it rather than AWS.
    expect(requests).toBeGreaterThan(before)
    expect(verdictsOf(doc)).toEqual({
      ...answered,
      ...Object.fromEntries(unstarted.map((t) => [t, 'skip'])),
    })
  }, 60_000)
})
