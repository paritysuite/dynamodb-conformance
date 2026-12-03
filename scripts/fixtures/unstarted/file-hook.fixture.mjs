// A file-level hook of the test file's own that throws.
// scripts/setup-hooks.test.mjs reads the results.

beforeAll(() => {
  throw new Error('file fixture refused')
})

it('first under the file hook', () => {})

describe('nested under the file hook', () => {
  it('second under the file hook', () => {})
})
