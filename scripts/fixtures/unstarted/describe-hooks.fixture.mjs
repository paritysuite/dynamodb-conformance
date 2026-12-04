// Hooks at describe level that throw or run out of time, beside tests that
// run and answer. scripts/setup-hooks.test.mjs reads the results.

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

describe('a hook that throws', () => {
  beforeAll(() => {
    throw new Error('fixture refused')
  })
  it('first under the throwing hook', () => {})
  it('second under the throwing hook', () => {})
  it.skip('declared skip under the throwing hook', () => {})
})

describe('a hook that runs out of time', () => {
  beforeAll(() => sleep(1_000), 200)
  it('first under the timed-out hook', () => {})
  it('second under the timed-out hook', () => {})
})

// Slower than the runner's 100 ms batching of results, so the first test's
// result is not sent with the hook still running.
describe('a slow hook that then throws', () => {
  beforeAll(async () => {
    await sleep(400)
    throw new Error('fixture refused late')
  })
  it('first under the slow hook', () => {})
})

describe('tests that start', () => {
  it('passes', () => {})
  it('fails with an answer', () => {
    expect(1).toBe(2)
  })
  it('skips itself', ({ skip }) => skip())
  it('runs out of time', () => sleep(1_000), 200)
})

// The suite's probe pattern (src/probe.ts): a beforeAll records the decline
// and a beforeEach skips each test, so the test starts before it skips.
describe('a probe that declines', () => {
  let declined = false
  beforeAll(() => {
    declined = true
  })
  beforeEach(({ skip }) => {
    if (declined) skip()
  })
  it('declined by its probe', () => {})
})
