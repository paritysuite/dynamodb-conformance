import { CreateTableCommand, PutItemCommand, SearchVectorsCommand, type AttributeValue, type CreateTableCommandInput, type SearchVectorsCommandInput } from '@aws-sdk/client-dynamodb'
import { ddb } from '../../../src/client.js'
import {
  absentTableName,
  uniqueTableName,
  deleteTable,
  expectDynamoError,
} from '../../../src/helpers.js'
import {
  skipUnlessVectorIndexes,
  skipUnlessVectorSearch,
  supportsVectorSearch,
  waitForVectorIndexSearchable,
  waitForVectorSearchable,
} from '../../../src/vector.js'
import { isUnsupportedFault } from '../../../src/infra.js'
import { indeterminateFrom } from '../../../src/indeterminate.js'

// Request-model-layer rejections (the "N validation errors detected" family)
// for the vector surface. The service-layer rejections with documented exact
// wording live in tests/tier3/error-messages/{vectorIndexes,searchVectors}.test.ts;
// this file covers the cells whose messages come from the request model, plus
// the not-found shape, asserted at error-code level.
//
// The search-condition cases at the end are the exception: they assert whole
// messages. Every refusal of a SearchConditionExpression is a
// ValidationException, so the error name cannot tell one comparator rule from
// another, and the message is the only thing that can.

function vectorTableInput(name: string): CreateTableCommandInput {
  return {
    TableName: name,
    AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
    KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
    BillingMode: 'PAY_PER_REQUEST',
    VectorIndexes: [
      {
        IndexName: 'vix',
        VectorAttribute: { AttributeName: 'embedding' },
        Dimensions: 3,
        DistanceFunction: 'COSINE',
        Projection: { ProjectionType: 'KEYS_ONLY' },
      },
    ],
  }
}

describe('CreateTable — vector index request validation', { tags: ['create-table', 'control-plane', 'vector', 'negative-path'] }, () => {
  skipUnlessVectorIndexes()

  // On a lenient target an "invalid" create can be accepted; delete the
  // table before failing so the assertion doesn't leak a table per run
  // (same shape as the tier3 vectorIndexes file).
  async function expectCreateRejected(
    input: CreateTableCommandInput,
    fragment: string,
  ): Promise<void> {
    await expectDynamoError(async () => {
      await ddb.send(new CreateTableCommand(input))
      await deleteTable(input.TableName!)
    }, 'ValidationException', fragment)
  }

  it('rejects Dimensions of 0 at the request model layer', async () => {
    const input = vectorTableInput(uniqueTableName('vec_val'))
    input.VectorIndexes![0].Dimensions = 0
    await expectCreateRejected(input, 'greater than or equal to 1')
  })

  it('rejects an index name shorter than 3 characters', async () => {
    const input = vectorTableInput(uniqueTableName('vec_val'))
    input.VectorIndexes![0].IndexName = 'ab'
    await expectCreateRejected(input, 'length greater than or equal to 3')
  })
})

// The table the SearchVectors cases share. `vix` is the plain index the
// request-model cases use. `filters` carries a search schema with one HASH
// attribute and three INLINE_FILTER attributes, one String and two Number: what
// a comparator may do depends on which kind of element it lands on and, for a
// filter attribute, on the attribute's type.
const tableName = uniqueTableName('vec_sval')
const S = (value: string): AttributeValue => ({ S: value })
const N = (value: number): AttributeValue => ({ N: String(value) })
const vec = (...ns: number[]): AttributeValue[] => ns.map(N)
const QUERY = vec(1, 0, 0)

function searchTableInput(): CreateTableCommandInput {
  const input = vectorTableInput(tableName)
  return {
    ...input,
    AttributeDefinitions: [
      ...input.AttributeDefinitions!,
      { AttributeName: 'tenant', AttributeType: 'S' },
      { AttributeName: 'category', AttributeType: 'S' },
      { AttributeName: 'price', AttributeType: 'N' },
      { AttributeName: 'rating', AttributeType: 'N' },
    ],
    VectorIndexes: [
      ...input.VectorIndexes!,
      {
        IndexName: 'filters',
        VectorAttribute: { AttributeName: 'embedding' },
        Dimensions: 3,
        DistanceFunction: 'COSINE',
        Projection: { ProjectionType: 'ALL' },
        SearchSchema: [
          { AttributeName: 'tenant', SearchSchemaElementType: 'HASH' },
          { AttributeName: 'category', SearchSchemaElementType: 'INLINE_FILTER' },
          { AttributeName: 'price', SearchSchemaElementType: 'INLINE_FILTER' },
          { AttributeName: 'rating', SearchSchemaElementType: 'INLINE_FILTER' },
        ],
      },
    ],
  }
}

// pk -> tenant, category, price, rating, embedding. Four items in tenant t1,
// spread so that each range below keeps some of them and drops others. p5 would
// pass every one of those ranges and sits in tenant t2, so a result that
// includes it has ignored the HASH attribute.
const ITEMS: Record<string, [string, string, number, number, number[]]> = {
  p1: ['t1', 'c1', 10, 1, [1, 0, 0]],
  p2: ['t1', 'c1', 20, 2, [0, 1, 0]],
  p3: ['t1', 'c2', 30, 3, [0, 0, 1]],
  p4: ['t1', 'c2', 40, 4, [0.6, 0.8, 0]],
  p5: ['t2', 'c1', 20, 2, [1, 0, 0]],
}

let created = false

beforeAll(async () => {
  if (!(await supportsVectorSearch())) return
  // Registered before the create so a partial setup still gets torn down.
  created = true
  await ddb.send(new CreateTableCommand(searchTableInput()))
  // Searchable, not merely ACTIVE. The not-found cases below assert on "does
  // not have the specified index", which is also the wording a freshly ACTIVE
  // index answers while the search endpoint is still catching up, so waiting
  // on the description alone could pass those cases for the wrong reason.
  await waitForVectorIndexSearchable({ tableName, indexName: 'vix', searchVector: QUERY })
  await waitForVectorIndexSearchable({
    tableName,
    indexName: 'filters',
    searchVector: QUERY,
    searchConditionExpression: 'tenant = :t',
    expressionAttributeValues: { ':t': S('probe') },
  })
  for (const [pk, [tenant, category, price, rating, embedding]] of Object.entries(ITEMS)) {
    await ddb.send(
      new PutItemCommand({
        TableName: tableName,
        Item: {
          pk: S(pk),
          tenant: S(tenant),
          category: S(category),
          price: N(price),
          rating: N(rating),
          embedding: { L: vec(...embedding) },
        },
      }),
    )
  }
  // Positive evidence that the index holds tenant t1 before any case reads a
  // result as the answer to its condition.
  await waitForVectorSearchable({
    tableName,
    indexName: 'filters',
    searchVector: QUERY,
    expectedCount: 4,
    searchConditionExpression: 'tenant = :t',
    expressionAttributeValues: { ':t': S('t1') },
  })
})

afterAll(async () => {
  if (created) await deleteTable(tableName)
})

describe('SearchVectors — request validation', { tags: ['search-vectors', 'data-plane', 'vector', 'negative-path'] }, () => {
  skipUnlessVectorSearch()

  it('rejects TopK of 0 at the request model layer', async () => {
    await expectDynamoError(
      () =>
        ddb.send(
          new SearchVectorsCommand({
            TableName: tableName,
            IndexName: 'vix',
            SearchVector: [{ N: '1' }, { N: '0' }, { N: '0' }],
            TopK: 0,
          }),
        ),
      'ValidationException',
      'greater than or equal to 1',
    )
  })

  it('rejects a search against an index the table does not have', async () => {
    await expectDynamoError(
      () =>
        ddb.send(
          new SearchVectorsCommand({
            TableName: tableName,
            IndexName: 'no-such-index',
            SearchVector: [{ N: '1' }, { N: '0' }, { N: '0' }],
            TopK: 1,
          }),
        ),
      'ValidationException',
      'does not have the specified index',
    )
  })

})

/** A condition and the values its placeholders name. */
type Condition = [expression: string, values: Record<string, AttributeValue>]

/**
 * A search of the `filters` index under a condition. It returns the input, not
 * the command, so that only the tests themselves send SearchVectors.
 */
function filtered([expression, values]: Condition, over: Partial<SearchVectorsCommandInput> = {}): SearchVectorsCommandInput {
  return {
    TableName: tableName,
    IndexName: 'filters',
    SearchVector: QUERY,
    TopK: 10,
    SearchConditionExpression: expression,
    ExpressionAttributeValues: values,
    ...over,
  }
}

/** The whole of a message, where expectDynamoError would otherwise match a fragment of it. */
const exactly = (message: string) => new RegExp(`^${message.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`)

// The three comparator rules, in the order real DynamoDB checks them (eu-west-2
// and us-west-2, 2026-11-30, identical in both and on repeats):
//
// 1. The HASH attribute has to appear in the expression. If it does not, that is
//    the answer, whatever the rest of the expression compares.
// 2. The HASH attribute takes = and nothing else. A range operator on it is this
//    fault even beside a valid equality on the same attribute.
// 3. An INLINE_FILTER attribute takes a range operator only if it is a Number.
//    The message names the first offending operator in the order the expression
//    is written.
//
// Whether the table and the index exist is settled before any of the three.
describe('SearchVectors — search condition comparators', { tags: ['search-vectors', 'data-plane', 'vector', 'negative-path'] }, () => {
  skipUnlessVectorSearch()

  const HASH_MISSING = 'SearchConditionExpression must have all HASH attributes in configured SearchSchema'
  const HASH_NOT_EQUALITY =
    'SearchConditionExpression must use = on the HASH attribute, not inside OR or NOT; HASH attribute: tenant'
  const numberOnly = (operator: string) =>
    `SearchConditionExpression allows this operator only on Number (N) attributes; operator: ${operator}, attribute: category, attribute type: S`

  const refuses = (condition: Condition, message: string) =>
    expectDynamoError(() => ddb.send(new SearchVectorsCommand(filtered(condition))), 'ValidationException', exactly(message))

  it('refuses a condition that leaves out the HASH attribute, whatever else it compares', async () => {
    const conditions: Condition[] = [
      ['category < :c', { ':c': S('c2') }],
      [':c < category', { ':c': S('c2') }],
      ['category = :c', { ':c': S('c2') }],
      ['price > :lo AND rating < :hi', { ':lo': N(15), ':hi': N(4) }],
      ['rating < :hi AND price > :lo', { ':lo': N(15), ':hi': N(4) }],
    ]
    for (const condition of conditions) await refuses(condition, HASH_MISSING)
  })

  it('refuses a range comparison on the HASH attribute written value-first', async () => {
    await refuses([':t < tenant', { ':t': S('t1') }], HASH_NOT_EQUALITY)
  })

  it('refuses = and a range operator together on the HASH attribute, in either order', async () => {
    const values = { ':t': S('t1'), ':u': S('t2') }
    await refuses(['tenant = :t AND tenant < :u', values], HASH_NOT_EQUALITY)
    await refuses(['tenant < :u AND tenant = :t', values], HASH_NOT_EQUALITY)
  })

  it('reports a range on the HASH attribute before one on a String filter attribute, in either order', async () => {
    const values = { ':t': S('t1'), ':c': S('c2') }
    await refuses(['tenant < :t AND category < :c', values], HASH_NOT_EQUALITY)
    await refuses(['category < :c AND tenant < :t', values], HASH_NOT_EQUALITY)
  })

  // The operator in the message is the one written, not the one the comparison
  // amounts to once the operands are put the usual way round.
  it('names the operator as written when a String filter attribute is compared value-first', async () => {
    await refuses(['tenant = :t AND :c < category', { ':t': S('t1'), ':c': S('c2') }], numberOnly('<'))
  })

  it('names the first range operator written when a String filter attribute takes two', async () => {
    const values = { ':t': S('t1'), ':c': S('c2'), ':d': S('c0') }
    await refuses(['tenant = :t AND category < :c AND category > :d', values], numberOnly('<'))
    await refuses(['tenant = :t AND category > :d AND category < :c', values], numberOnly('>'))
  })

  it('refuses a range operator on a String filter attribute that also has an equality, in either order', async () => {
    const values = { ':t': S('t1'), ':c': S('c2'), ':d': S('c9') }
    await refuses(['tenant = :t AND category = :c AND category < :d', values], numberOnly('<'))
    await refuses(['tenant = :t AND category < :d AND category = :c', values], numberOnly('<'))
  })

  it('refuses a String filter attribute’s range beside a Number one’s, in either order', async () => {
    const values = { ':t': S('t1'), ':c': S('c2'), ':lo': N(15) }
    await refuses(['tenant = :t AND category < :c AND price > :lo', values], numberOnly('<'))
    await refuses(['tenant = :t AND price > :lo AND category < :c', values], numberOnly('<'))
  })

  // Conditions that each break one of the three rules on the real index, and
  // two equalities on one attribute (refused on the HASH attribute, accepted on
  // a filter attribute). Sent to a table or an index that is not there, none of
  // them is reached: the lookup answers first (eu-west-2 and us-west-2,
  // 2026-12-02).
  const BROKEN: Condition[] = [
    ['category < :c', { ':c': S('c2') }],
    ['tenant < :t', { ':t': S('t1') }],
    ['tenant = :t AND tenant < :u', { ':t': S('t1'), ':u': S('t2') }],
    ['tenant = :t AND category < :c', { ':t': S('t1'), ':c': S('c2') }],
    [':c < category', { ':c': S('c2') }],
    ['tenant = :t AND tenant = :u', { ':t': S('t1'), ':u': S('t2') }],
    ['tenant = :t AND category = :c AND category = :d', { ':t': S('t1'), ':c': S('c1'), ':d': S('c2') }],
    ['tenant = :t AND category = :c AND category = :d', { ':t': S('t1'), ':c': S('c1'), ':d': S('c1') }],
  ]

  // ported from aws-emulator-evaluation-suite: dynamodb/search-vectors-not-found
  it('answers that the table is missing before reading the condition', async () => {
    const absent = { TableName: absentTableName('vec_sval_absent') }
    const requests = [
      new SearchVectorsCommand({ ...absent, IndexName: 'filters', SearchVector: QUERY, TopK: 10 }),
      ...BROKEN.map((condition) => new SearchVectorsCommand(filtered(condition, absent))),
    ]
    for (const request of requests) {
      await expectDynamoError(
        () => ddb.send(request),
        'ResourceNotFoundException',
        exactly('Requested resource not found'),
      )
    }
  })

  it('answers that the index is missing before reading the condition', async () => {
    for (const condition of BROKEN) {
      await expectDynamoError(
        () => ddb.send(new SearchVectorsCommand(filtered(condition, { IndexName: 'no-such-index' }))),
        'ValidationException',
        exactly('The table does not have the specified index: no-such-index'),
      )
    }
  })
})

// The accepted side of the same rules. A Number filter attribute takes range
// operators freely: two of them, on one attribute or on two, in any order,
// written either way round, and beside an equality on the same attribute. Every
// comparison in the expression applies, so the result is what passes all of
// them within the one tenant.
describe('SearchVectors — comparisons on Number filter attributes', { tags: ['search-vectors', 'data-plane', 'vector'] }, () => {
  skipUnlessVectorSearch()

  /** The keys a condition returns, sorted: these cases are about which items pass, not their order. */
  async function matching(condition: Condition): Promise<string[]> {
    const res = await ddb.send(new SearchVectorsCommand(filtered(condition)))
    return (res.SearchResults ?? []).map((r) => r.Item!.pk!.S!).sort()
  }

  it('applies range comparisons on two Number filter attributes, in any order', async () => {
    const values = { ':t': S('t1'), ':lo': N(15), ':hi': N(4) }
    expect(await matching(['tenant = :t AND price > :lo AND rating < :hi', values])).toEqual(['p2', 'p3'])
    expect(await matching(['tenant = :t AND rating < :hi AND price > :lo', values])).toEqual(['p2', 'p3'])
    expect(await matching(['price > :lo AND rating < :hi AND tenant = :t', values])).toEqual(['p2', 'p3'])
  })

  it('applies two range comparisons on one Number filter attribute, in either order', async () => {
    const values = { ':t': S('t1'), ':lo': N(15), ':hi': N(35) }
    expect(await matching(['tenant = :t AND price > :lo AND price < :hi', values])).toEqual(['p2', 'p3'])
    expect(await matching(['tenant = :t AND price < :hi AND price > :lo', values])).toEqual(['p2', 'p3'])
  })

  it('applies a comparison written value-first as the comparison it states', async () => {
    expect(await matching(['tenant = :t AND :lo < price', { ':t': S('t1'), ':lo': N(15) }])).toEqual(['p2', 'p3', 'p4'])
    expect(await matching([':t = tenant AND :p = price', { ':t': S('t1'), ':p': N(20) }])).toEqual(['p2'])
  })

  it('applies = and a range operator on one Number filter attribute together, in either order', async () => {
    const values = { ':t': S('t1'), ':p': N(20), ':hi': N(35) }
    expect(await matching(['tenant = :t AND price = :p AND price < :hi', values])).toEqual(['p2'])
    expect(await matching(['tenant = :t AND price < :hi AND price = :p', values])).toEqual(['p2'])
  })
})

// The operators an INLINE_FILTER attribute takes beyond =, and what each does
// with an item that lacks the attribute (eu-west-2 and us-west-2, 2026-12-02,
// identical in both and on repeats). <>, NOT and attribute_not_exists match
// such an item; =, IN, the range operators and BETWEEN do not. Numbers on a
// filter attribute compare as doubles, so 20 and 20.000000000000001 are equal
// there.
describe('SearchVectors — filter operators and missing attributes', { tags: ['search-vectors', 'data-plane', 'vector'] }, () => {
  skipUnlessVectorSearch()

  // Tenant t3 on the shared table, written here so that only this block depends
  // on it. Two items each lack one filter attribute, and q5's price is 20 to 17
  // significant digits, a different number from q2's 20 that rounds to the same
  // double. The values are strings so they reach the table as written.
  const T3_ITEMS: Record<string, { category?: string; price?: string; embedding: number[] }> = {
    q1: { category: 'c1', price: '10', embedding: [1, 0, 0] },
    q2: { category: 'c2', price: '20', embedding: [0, 1, 0] },
    q3: { price: '30', embedding: [0, 0, 1] },
    q4: { category: 'c1', embedding: [0.6, 0.8, 0] },
    q5: { category: 'c3', price: '20.000000000000001', embedding: [0.8, 0.6, 0] },
  }

  let supported = true
  /** What setting up the t3 items threw, if it was anything but an unsupported fault. */
  let buildError: unknown
  /** Each t3 item the table refused, with its error. */
  const refused = new Map<string, unknown>()

  beforeAll(async () => {
    if (!(await supportsVectorSearch())) return
    try {
      // Each item is written on its own, so a refused one fails only the tests
      // whose answer includes it.
      for (const [pk, { category, price, embedding }] of Object.entries(T3_ITEMS)) {
        const item: Record<string, AttributeValue> = { pk: S(pk), tenant: S('t3'), embedding: { L: vec(...embedding) } }
        if (category !== undefined) item.category = S(category)
        if (price !== undefined) item.price = { N: price }
        try {
          await ddb.send(new PutItemCommand({ TableName: tableName, Item: item }))
        } catch (e: unknown) {
          if (isUnsupportedFault(e) || indeterminateFrom(e)) throw e
          refused.set(pk, e)
        }
      }
      await waitForVectorSearchable({
        tableName,
        indexName: 'filters',
        searchVector: QUERY,
        expectedCount: Object.keys(T3_ITEMS).length - refused.size,
        searchConditionExpression: 'tenant = :t',
        expressionAttributeValues: { ':t': S('t3') },
      })
    } catch (e: unknown) {
      // Only an unsupported fault skips. A hook that throws leaves its tests
      // unrun, so any other error is kept and each test fails on it.
      if (isUnsupportedFault(e)) supported = false
      else buildError = e
    }
  })

  beforeEach(({ skip }) => {
    if (!supported) skip()
    if (buildError) throw buildError
  })

  /** Fails the test with the error that kept any of these items out of the table. */
  const need = (...pks: string[]) => {
    for (const pk of pks) if (refused.has(pk)) throw refused.get(pk)
  }

  /** The keys a condition on the `filters` index returns within tenant t3, sorted. */
  async function matchingT3(expression: string, values: Record<string, AttributeValue> = {}): Promise<string[]> {
    const res = await ddb.send(
      new SearchVectorsCommand(filtered([`tenant = :t AND ${expression}`, { ':t': S('t3'), ...values }])),
    )
    return (res.SearchResults ?? []).map((r) => r.Item!.pk!.S!).sort()
  }

  it('matches an item that lacks the attribute with <> and with NOT', async () => {
    need('q2', 'q3', 'q4', 'q5')
    expect(await matchingT3('category <> :c', { ':c': S('c1') })).toEqual(['q2', 'q3', 'q5'])
    expect(await matchingT3('NOT category = :c', { ':c': S('c1') })).toEqual(['q2', 'q3', 'q5'])
    expect(await matchingT3('price <> :p', { ':p': N(10) })).toEqual(['q2', 'q3', 'q4', 'q5'])
  })

  it('matches presence with attribute_exists and attribute_not_exists', async () => {
    need('q1', 'q2', 'q3', 'q5')
    expect(await matchingT3('attribute_not_exists(category)')).toEqual(['q3'])
    expect(await matchingT3('attribute_exists(price)')).toEqual(['q1', 'q2', 'q3', 'q5'])
  })

  it('applies IN with one value and with several', async () => {
    need('q1', 'q2', 'q5')
    expect(await matchingT3('category IN (:c)', { ':c': S('c2') })).toEqual(['q2'])
    expect(await matchingT3('category IN (:a, :b)', { ':a': S('c2'), ':b': S('c3') })).toEqual(['q2', 'q5'])
    expect(await matchingT3('price IN (:a, :b)', { ':a': N(10), ':b': N(99) })).toEqual(['q1'])
  })

  it('applies OR between filter conditions, and NOT around a group', async () => {
    need('q1', 'q2', 'q3', 'q4', 'q5')
    expect(await matchingT3('(category = :c OR price < :p)', { ':c': S('c2'), ':p': N(15) })).toEqual(['q1', 'q2'])
    // q4 has no price, so the group is false for it and NOT makes it true.
    expect(await matchingT3('NOT (category = :c AND price > :p)', { ':c': S('c1'), ':p': N(5) })).toEqual(['q2', 'q3', 'q4', 'q5'])
  })

  it('applies BETWEEN inclusive of both bounds, which may be equal', async () => {
    need('q1', 'q2', 'q5')
    expect(await matchingT3('price BETWEEN :lo AND :hi', { ':lo': N(10), ':hi': N(20) })).toEqual(['q1', 'q2', 'q5'])
    expect(await matchingT3('price BETWEEN :lo AND :hi', { ':lo': N(20), ':hi': N(20) })).toEqual(['q2', 'q5'])
  })

  it('compares Number filter values as doubles', async () => {
    need('q2', 'q3', 'q5')
    expect(await matchingT3('price = :p', { ':p': N(20) })).toEqual(['q2', 'q5'])
    expect(await matchingT3('price = :p', { ':p': { N: '20.000000000000001' } })).toEqual(['q2', 'q5'])
    expect(await matchingT3('price > :p', { ':p': N(20) })).toEqual(['q3'])
  })
})

// A Number HASH attribute, on a table of its own because it needs another
// search schema (eu-west-2 and us-west-2, 2026-12-02). Unlike a filter
// attribute, it matches the number exactly: 20 and 20.000000000000001 are two
// values here, though they are the same double.
describe('SearchVectors — Number HASH attribute', { tags: ['search-vectors', 'data-plane', 'vector'] }, () => {
  skipUnlessVectorSearch()

  const serialTable = uniqueTableName('vec_serial')
  const SERIAL_ITEMS: Record<string, string> = { s1: '20', s2: '20.000000000000001' }
  let serialCreated = false
  let supported = true
  /** What building the serial table threw, if it was anything but an unsupported fault. */
  let buildError: unknown

  beforeAll(async () => {
    if (!(await supportsVectorSearch())) return
    try {
      serialCreated = true
      await ddb.send(new CreateTableCommand({
        TableName: serialTable,
        AttributeDefinitions: [
          { AttributeName: 'pk', AttributeType: 'S' },
          { AttributeName: 'serial', AttributeType: 'N' },
        ],
        KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
        BillingMode: 'PAY_PER_REQUEST',
        VectorIndexes: [
          {
            IndexName: 'byserial',
            VectorAttribute: { AttributeName: 'embedding' },
            Dimensions: 3,
            DistanceFunction: 'COSINE',
            Projection: { ProjectionType: 'KEYS_ONLY' },
            SearchSchema: [{ AttributeName: 'serial', SearchSchemaElementType: 'HASH' }],
          },
        ],
      }))
      await waitForVectorIndexSearchable({
        tableName: serialTable,
        indexName: 'byserial',
        searchVector: QUERY,
        searchConditionExpression: 'serial = :n',
        expressionAttributeValues: { ':n': N(-1) },
      })
      for (const [pk, serial] of Object.entries(SERIAL_ITEMS)) {
        await ddb.send(
          new PutItemCommand({
            TableName: serialTable,
            Item: { pk: S(pk), serial: { N: serial }, embedding: { L: vec(1, 0, 0) } },
          }),
        )
      }
      for (const serial of Object.values(SERIAL_ITEMS)) {
        await waitForVectorSearchable({
          tableName: serialTable,
          indexName: 'byserial',
          searchVector: QUERY,
          expectedCount: 1,
          searchConditionExpression: 'serial = :n',
          expressionAttributeValues: { ':n': { N: serial } },
        })
      }
    } catch (e: unknown) {
      // Only an unsupported fault skips. A hook that throws leaves its tests
      // unrun, so any other error is kept and each test fails on it.
      if (isUnsupportedFault(e)) supported = false
      else buildError = e
    }
  })

  beforeEach(({ skip }) => {
    if (!supported) skip()
    if (buildError) throw buildError
  })

  afterAll(async () => {
    if (serialCreated) await deleteTable(serialTable)
  })

  it('matches a Number HASH attribute exactly, not as a double', async () => {
    const bySerial = async (serial: string) => {
      const res = await ddb.send(
        new SearchVectorsCommand({
          TableName: serialTable,
          IndexName: 'byserial',
          SearchVector: QUERY,
          TopK: 10,
          SearchConditionExpression: 'serial = :n',
          ExpressionAttributeValues: { ':n': { N: serial } },
        }),
      )
      return (res.SearchResults ?? []).map((r) => r.Item!.pk!.S!).sort()
    }
    expect(await bySerial('20')).toEqual(['s1'])
    expect(await bySerial('20.0')).toEqual(['s1'])
    expect(await bySerial('20.000000000000001')).toEqual(['s2'])
  })
})

/**
 * `count` conditions joined by AND: the HASH condition on tenant t1, then
 * `price <> :cN` for prices no t1 item has, so every t1 item matches.
 */
function conditions(count: number): Condition {
  const values: Record<string, AttributeValue> = { ':t': S('t1') }
  const parts = ['tenant = :t']
  for (let i = 0; i < count - 1; i++) {
    parts.push(`price <> :c${i}`)
    values[`:c${i}`] = N(1000 + i)
  }
  return [parts.join(' AND '), values]
}

/** An IN list of `count` values on price, 0 to count - 1, within tenant t1. */
function priceIn(count: number): Condition {
  const values: Record<string, AttributeValue> = Object.fromEntries(Array.from({ length: count }, (_, i) => [`:i${i}`, N(i)]))
  return [`tenant = :t AND price IN (${Object.keys(values).join(', ')})`, { ':t': S('t1'), ...values }]
}

// The limits of a SearchConditionExpression, met exactly (eu-west-2 and
// us-west-2, 2026-12-02). The cases one past each limit are in the next block.
describe('SearchVectors — search condition limits, met exactly', { tags: ['search-vectors', 'data-plane', 'vector'] }, () => {
  skipUnlessVectorSearch()

  /** The keys a condition on the `filters` index returns, sorted. */
  async function matching(condition: Condition): Promise<string[]> {
    const res = await ddb.send(new SearchVectorsCommand(filtered(condition)))
    return (res.SearchResults ?? []).map((r) => r.Item!.pk!.S!).sort()
  }

  it('accepts 50 conditions, counting the HASH condition', async () => {
    expect(await matching(conditions(50))).toEqual(['p1', 'p2', 'p3', 'p4'])
  })

  it('accepts an IN list of 100 values', async () => {
    // Prices 0 to 99 take in every t1 item: 10, 20, 30 and 40.
    expect(await matching(priceIn(100))).toEqual(['p1', 'p2', 'p3', 'p4'])
  })
})

// Limits and operand rules of a SearchConditionExpression (eu-west-2 and
// us-west-2, 2026-12-02, identical in both and on repeats). As above, every
// refusal is a ValidationException, so the message is what tells them apart.
describe('SearchVectors — search condition limits and operand rules', { tags: ['search-vectors', 'data-plane', 'vector', 'negative-path'] }, () => {
  skipUnlessVectorSearch()

  // Every case runs against tenant t1 of the shared table.
  const refuses = (expression: string, values: Record<string, AttributeValue>, message: string) =>
    expectDynamoError(
      () => ddb.send(new SearchVectorsCommand(filtered([expression, { ':t': S('t1'), ...values }]))),
      'ValidationException',
      exactly(message),
    )
  const invalid = (reason: string) => `Invalid SearchConditionExpression: ${reason}`

  it('refuses the condition functions other than the two existence checks', async () => {
    const cases: [string, Record<string, AttributeValue>, string][] = [
      ['contains(category, :c)', { ':c': S('c') }, 'contains'],
      ['size(category) > :n', { ':n': N(1) }, 'size'],
      ['attribute_type(category, :y)', { ':y': S('S') }, 'attribute_type'],
    ]
    for (const [condition, values, fn] of cases) {
      await refuses(`tenant = :t AND ${condition}`, values, invalid(`The function is not allowed in a search condition; function: ${fn}`))
    }
  })

  it('refuses 51 conditions, counting the HASH condition', async () => {
    const [fiftyOne, fiftyOneValues] = conditions(51)
    await refuses(fiftyOne, fiftyOneValues, invalid('The expression contains too many conditions; number of conditions: 51, maximum: 50'))
  })

  it('refuses an IN list of 101 values', async () => {
    const [expression, values] = priceIn(101)
    await refuses(expression, values, invalid('The IN operator is provided with too many operands; number of operands: 101'))
  })

  it('refuses BETWEEN bounds in the wrong order, comparing them exactly rather than as doubles', async () => {
    await refuses(
      'tenant = :t AND price BETWEEN :lo AND :hi',
      { ':lo': N(20), ':hi': N(10) },
      invalid('The BETWEEN operator requires upper bound to be greater than or equal to lower bound; lower bound operand: AttributeValue: {N:20}, upper bound operand: AttributeValue: {N:10}'),
    )
    await refuses(
      'tenant = :t AND price BETWEEN :lo AND :hi',
      { ':lo': { N: '20.000000000000001' }, ':hi': N(20) },
      invalid('The BETWEEN operator requires upper bound to be greater than or equal to lower bound; lower bound operand: AttributeValue: {N:20.000000000000001}, upper bound operand: AttributeValue: {N:20}'),
    )
  })

  it('refuses BETWEEN bounds of two types', async () => {
    await refuses(
      'tenant = :t AND price BETWEEN :lo AND :hi',
      { ':lo': N(10), ':hi': S('20') },
      invalid('The BETWEEN operator requires same data type for lower and upper bounds; lower bound operand: AttributeValue: {N:10}, upper bound operand: AttributeValue: {S:20}'),
    )
  })

  it('refuses the compared attribute itself as an IN value or a BETWEEN bound', async () => {
    await refuses(
      'tenant = :t AND price IN (:p, price)',
      { ':p': N(10) },
      invalid('The first operand must be distinct from the remaining operands for this operator or function; operator: IN, first operand: [price]'),
    )
    await refuses(
      'tenant = :t AND price BETWEEN :p AND price',
      { ':p': N(10) },
      invalid('The first operand must be distinct from the remaining operands for this operator or function; operator: BETWEEN, first operand: [price]'),
    )
  })

  it('refuses redundant parentheses', async () => {
    await refuses('tenant = :t AND ((price = :p))', { ':p': N(20) }, invalid('The expression has redundant parentheses;'))
  })

  it('refuses more than 300 operators', async () => {
    await refuses(`tenant = :t AND ${'NOT '.repeat(298)}price = :p`, { ':p': N(20) }, invalid('The expression contains too many operators; operator count: 301'))
  })

  it('refuses an expression longer than 4,096 bytes', async () => {
    const base = 'tenant = :t AND price > :p'
    await refuses(base + ' '.repeat(4097 - base.length), { ':p': N(1) }, invalid('Expression size has exceeded the maximum allowed size;'))
  })
})
