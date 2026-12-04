import {
  ExecuteStatementCommand,
  GetItemCommand,
  PutItemCommand,
  type AttributeValue,
} from '@aws-sdk/client-dynamodb'
import { ddb } from '../../../src/client.js'
import { declinesPartiql, probeSupport, skipIfDeclined, SUPPORTED, type ProbeOutcome } from '../../../src/probe.js'
import {
  declareTables,
  hashTableDef,
  hashNTableDef,
  compositeTableDef,
  compositeNTableDef,
  cleanupItems,
  expectDynamoError,
} from '../../../src/helpers.js'

declareTables(hashTableDef, hashNTableDef, compositeTableDef, compositeNTableDef)

// How DynamoDB's PartiQL parser reads the forms a statement can take beyond the
// basics: number literals written with an exponent or without a leading digit,
// comments, ORDER BY, and the refusals that keep a malformed statement from
// running as something else. Verified against real AWS (eu-west-2, October
// 2026). The exact rejection strings are pinned in
// tests/tier3/error-messages/partiqlGrammar.test.ts; this file asserts what
// runs, what comes back, and that a refused statement changes nothing.
//
// no negative-path: acceptance-mixed (asserts accepted and rejected forms)
describe('PartiQL - grammar', { tags: ['partiql', 'data-plane'] }, () => {
  let supported = true
  let probe: ProbeOutcome = SUPPORTED
  const S = hashTableDef.name
  const N = hashNTableDef.name
  const SN = compositeNTableDef.name
  const SS = compositeTableDef.name

  const numberKeys = ['7310000', '7.3', '-7.3'].map((n) => ({ pk: { N: n } }))
  const insertedNumberKeys = ['7320000', '7.325', '7330000'].map((n) => ({ pk: { N: n } }))
  const stringKeys = ['pq-grammar-a', 'pq-grammar-b', 'pq-grammar-c'].map((s) => ({ pk: { S: s } }))
  const orderKeys = ['1', '2', '3'].map((n) => ({ pk: { S: 'pq-grammar-order' }, sk: { N: n } }))
  // Four rows in one partition, x = 1 to 4, for an OR filter beside ORDER BY.
  const orRows = [1, 2, 3, 4].map((x) => ({ pk: { S: 'pq-grammar-or' }, sk: { S: `row-${x}` }, x: { N: String(x) } }))
  const orKeys = orRows.map(({ pk, sk }) => ({ pk, sk }))
  const repeatedNumberKey = { pk: { N: '7340000' } }
  // One row with nested values, for select lists that name an attribute twice.
  const selectRow: Record<string, AttributeValue> = {
    pk: { S: 'pq-grammar-select' },
    sk: { S: 'row-1' },
    x: { N: '1' },
    a: { M: { b: { N: '1' }, c: { N: '2' } } },
    c: { M: { b: { N: '3' } } },
    l: { L: [{ N: '1' }, { N: '2' }] },
    m: { L: [{ N: '3' }] },
  }
  // Every INSERT in the literal sections below writes to this partition, under a
  // sort key of its own. A refused one writes nothing, but its key is cleaned up
  // all the same in case a target accepts it.
  const INSERTS = 'pq-grammar-insert'
  const insertKeys: Record<string, AttributeValue>[] = []

  beforeAll(async () => {
    // The same canary the other PartiQL files run: a target signalling the
    // operation is unimplemented skips rather than failing every case.
    probe = await probeSupport(async () => {
      await ddb.send(new ExecuteStatementCommand({
        Statement: `SELECT * FROM "${S}" WHERE pk = 'partiql-grammar-canary'`,
      }))
    }, { declines: declinesPartiql })
    supported = probe.kind === 'supported'
    if (!supported) return
    for (const key of numberKeys) {
      await ddb.send(new PutItemCommand({ TableName: N, Item: { ...key, tag: { S: 'grammar' } } }))
    }
    for (const key of stringKeys) {
      await ddb.send(new PutItemCommand({ TableName: S, Item: { ...key, tag: { S: 'grammar' } } }))
    }
    for (const key of orderKeys) {
      await ddb.send(new PutItemCommand({ TableName: SN, Item: key }))
    }
    for (const row of orRows) {
      await ddb.send(new PutItemCommand({ TableName: SS, Item: row }))
    }
    await ddb.send(new PutItemCommand({ TableName: N, Item: { ...repeatedNumberKey, tag: { S: 'grammar' } } }))
    await ddb.send(new PutItemCommand({ TableName: SS, Item: selectRow }))
  })

  beforeEach((ctx) => skipIfDeclined(ctx, probe))

  afterAll(async () => {
    await cleanupItems(N, [...numberKeys, ...insertedNumberKeys, repeatedNumberKey])
    await cleanupItems(S, stringKeys)
    await cleanupItems(SN, orderKeys)
    await cleanupItems(SS, [...orKeys, { pk: selectRow.pk, sk: selectRow.sk }, ...insertKeys])
  })

  async function select(Statement: string, Parameters?: AttributeValue[]): Promise<Record<string, AttributeValue>[]> {
    const res = await ddb.send(new ExecuteStatementCommand({ Statement, Parameters, ConsistentRead: true }))
    return res.Items ?? []
  }

  async function stored(TableName: string, Key: Record<string, AttributeValue>) {
    const res = await ddb.send(new GetItemCommand({ TableName, Key, ConsistentRead: true }))
    return res.Item
  }

  /**
   * An INSERT into the composite table whose literal carries `member` beside
   * the key, under a sort key of its own.
   */
  function insertOf(sk: string, member: string) {
    const key = { pk: { S: INSERTS }, sk: { S: sk } }
    insertKeys.push(key)
    return { key, Statement: `INSERT INTO "${SS}" VALUE {'pk': '${INSERTS}', 'sk': '${sk}', ${member}}` }
  }

  /** Expect an INSERT to be refused and to have written nothing. */
  async function expectInsertRefused(insert: ReturnType<typeof insertOf>) {
    await expectDynamoError(
      () => ddb.send(new ExecuteStatementCommand({ Statement: insert.Statement })),
      'ValidationException',
    )
    expect(await stored(SS, insert.key)).toBeUndefined()
  }

  /** Run an INSERT that should be accepted and hand back what it stored. */
  async function inserted(insert: ReturnType<typeof insertOf>) {
    await ddb.send(new ExecuteStatementCommand({ Statement: insert.Statement }))
    return stored(SS, insert.key)
  }

  // ── Number literals ──────────────────────────────────────────────────

  it('an exponent literal in WHERE matches the number it denotes', async () => {
    const items = await select(`SELECT * FROM "${N}" WHERE pk = 7.31e6`)
    expect(items).toHaveLength(1)
    expect(items[0].pk).toEqual({ N: '7310000' })
  })

  it('an upper-case E, an explicit sign and a shifted mantissa all match the same number', async () => {
    for (const literal of ['7.31E6', '7.31e+6', '731e4', '73100000e-1']) {
      const items = await select(`SELECT * FROM "${N}" WHERE pk = ${literal}`)
      expect(items, literal).toHaveLength(1)
      expect(items[0].pk, literal).toEqual({ N: '7310000' })
    }
  })

  it('an exponent literal in an INSERT stores the number it denotes', async () => {
    await ddb.send(new ExecuteStatementCommand({
      Statement: `INSERT INTO "${N}" VALUE {'pk': 7.32e6, 'tag': 'grammar'}`,
    }))
    expect(await stored(N, { pk: { N: '7320000' } })).toBeDefined()
  })

  it('a number with no leading digit matches in WHERE', async () => {
    const items = await select(`SELECT * FROM "${N}" WHERE pk = .73e1`)
    expect(items).toHaveLength(1)
    expect(items[0].pk).toEqual({ N: '7.3' })
  })

  it('a negative number with no leading digit matches in WHERE', async () => {
    const items = await select(`SELECT * FROM "${N}" WHERE pk = -.73e1`)
    expect(items).toHaveLength(1)
    expect(items[0].pk).toEqual({ N: '-7.3' })
  })

  it('a number with no leading digit in an INSERT stores the number it denotes', async () => {
    await ddb.send(new ExecuteStatementCommand({
      Statement: `INSERT INTO "${N}" VALUE {'pk': .7325e1, 'tag': 'grammar'}`,
    }))
    expect(await stored(N, { pk: { N: '7.325' } })).toBeDefined()
  })

  it('an exponent that does not fit a 32-bit integer is refused', async () => {
    await expectDynamoError(
      () => ddb.send(new ExecuteStatementCommand({ Statement: `SELECT * FROM "${N}" WHERE pk = 1e99999999999` })),
      'ValidationException',
    )
  })

  // ── Comments ─────────────────────────────────────────────────────────

  it('a line comment after the statement is ignored', async () => {
    const items = await select(`SELECT * FROM "${S}" WHERE pk = 'pq-grammar-a' -- a note`)
    expect(items).toHaveLength(1)
    expect(items[0].pk).toEqual({ S: 'pq-grammar-a' })
  })

  it('a line comment between FROM and WHERE leaves the WHERE clause in force', async () => {
    // Read as anything other than whitespace, the comment would either refuse
    // the statement or swallow the WHERE clause and return every row.
    const items = await select(`SELECT * FROM "${S}" -- a note\nWHERE pk = 'pq-grammar-b'`)
    expect(items).toHaveLength(1)
    expect(items[0].pk).toEqual({ S: 'pq-grammar-b' })
  })

  it('a line comment before the statement is ignored', async () => {
    const items = await select(`-- a note\nSELECT * FROM "${S}" WHERE pk = 'pq-grammar-a'`)
    expect(items).toHaveLength(1)
  })

  it('a block comment between clauses is ignored', async () => {
    const items = await select(`SELECT * FROM "${S}" /* a note */ WHERE pk = 'pq-grammar-c'`)
    expect(items).toHaveLength(1)
    expect(items[0].pk).toEqual({ S: 'pq-grammar-c' })
  })

  it('a block comment after the statement is ignored', async () => {
    const items = await select(`SELECT * FROM "${S}" WHERE pk = 'pq-grammar-c' /* a note */`)
    expect(items).toHaveLength(1)
  })

  it('a hash comment is refused', async () => {
    await expectDynamoError(
      () => ddb.send(new ExecuteStatementCommand({ Statement: `SELECT * FROM "${S}" WHERE pk = 'pq-grammar-a' # a note` })),
      'ValidationException',
    )
  })

  // ── ORDER BY ─────────────────────────────────────────────────────────

  it('ORDER BY the sort key DESC returns the rows in descending order', async () => {
    const items = await select(`SELECT * FROM "${SN}" WHERE pk = 'pq-grammar-order' ORDER BY sk DESC`)
    expect(items.map((i) => i.sk.N)).toEqual(['3', '2', '1'])
  })

  it('ORDER BY the sort key ASC returns the rows in ascending order', async () => {
    const items = await select(`SELECT * FROM "${SN}" WHERE pk = 'pq-grammar-order' ORDER BY sk ASC`)
    expect(items.map((i) => i.sk.N)).toEqual(['1', '2', '3'])
  })

  // Captured in eu-west-2 and us-east-1, 2026-11-05. An OR that stays inside
  // one partition still reads that partition in key order, so ORDER BY on the
  // sort key is accepted beside it.
  it('ORDER BY the sort key DESC is accepted on an OR filter inside one partition', async () => {
    const items = await select(`SELECT * FROM "${SS}" WHERE pk = 'pq-grammar-or' AND (x = 1 OR x = 2) ORDER BY sk DESC`)
    expect(items.map((i) => i.sk.S)).toEqual(['row-2', 'row-1'])
  })

  it('ORDER BY the sort key is accepted on an OR filter inside one partition', async () => {
    const items = await select(`SELECT * FROM "${SS}" WHERE pk = 'pq-grammar-or' AND (x = 1 OR x = 3) ORDER BY sk`)
    expect(items.map((i) => i.sk.S)).toEqual(['row-1', 'row-3'])
  })

  // ── The same partition key written twice ─────────────────────────────

  // Captured in eu-west-2 and us-east-1, 2026-11-03. Two equalities on the
  // partition key that name the same value are one key, not a contradiction.
  it('a number key written twice in two spellings of the same value reads that key', async () => {
    const items = await select(`SELECT * FROM "${N}" WHERE pk = 7340000 AND pk = 7340000.0`)
    expect(items).toHaveLength(1)
    expect(items[0].pk).toEqual({ N: '7340000' })
  })

  it('a number key given as two equal parameters reads that key', async () => {
    const items = await select(`SELECT * FROM "${N}" WHERE pk = ? AND pk = ?`, [{ N: '7340000' }, { N: '7340000.0' }])
    expect(items).toHaveLength(1)
    expect(items[0].pk).toEqual({ N: '7340000' })
  })

  it('a string key written twice as the same literal reads the partition', async () => {
    const items = await select(`SELECT * FROM "${SS}" WHERE pk = 'pq-grammar-or' AND pk = 'pq-grammar-or'`)
    expect(items.map((i) => i.sk.S)).toEqual(['row-1', 'row-2', 'row-3', 'row-4'])
  })

  // ── Refusals that must not run as something else ────────────────────

  it('an INSERT with a token left over is refused and writes nothing', async () => {
    await expectDynamoError(
      () => ddb.send(new ExecuteStatementCommand({ Statement: `INSERT INTO "${N}" VALUE {'pk': 7330000} foo` })),
      'ValidationException',
    )
    expect(await stored(N, { pk: { N: '7330000' } })).toBeUndefined()
  })

  it('a SELECT with a table alias is refused rather than read without its WHERE clause', async () => {
    await expectDynamoError(
      () => ddb.send(new ExecuteStatementCommand({ Statement: `SELECT * FROM "${S}" t WHERE pk = 'pq-grammar-a'` })),
      'ValidationException',
    )
  })

  it('a DELETE with a table alias is refused and deletes nothing', async () => {
    await expectDynamoError(
      () => ddb.send(new ExecuteStatementCommand({ Statement: `DELETE FROM "${S}" t WHERE pk = 'pq-grammar-a'` })),
      'ValidationException',
    )
    expect(await stored(S, { pk: { S: 'pq-grammar-a' } })).toBeDefined()
  })

  it('a DELETE with ORDER BY is refused and deletes nothing', async () => {
    await expectDynamoError(
      () => ddb.send(new ExecuteStatementCommand({ Statement: `DELETE FROM "${S}" WHERE pk = 'pq-grammar-b' ORDER BY pk` })),
      'ValidationException',
    )
    expect(await stored(S, { pk: { S: 'pq-grammar-b' } })).toBeDefined()
  })

  // ── Quoting ──────────────────────────────────────────────────────────

  // Captured in eu-west-2 and us-west-2, 2026-11-30, as is everything from here
  // to the end of the file.
  //
  // Single quotes make a string and double quotes make a name. A table name in
  // single quotes is therefore not a name, and a value in double quotes is an
  // attribute of that name, which no item has.
  // ported from aws-emulator-evaluation-suite: dynamodb/execute-statement-quoting-rules
  it('a single-quoted table name and an unquoted size key are refused, and a double-quoted value matches nothing', async () => {
    const key = { pk: { S: INSERTS }, sk: { S: 'single-quoted-table' } }
    insertKeys.push(key)
    await expectDynamoError(
      () => ddb.send(new ExecuteStatementCommand({
        Statement: `INSERT INTO '${SS}' VALUE {'pk': '${INSERTS}', 'sk': 'single-quoted-table'}`,
      })),
      'ValidationException',
    )
    expect(await stored(SS, key)).toBeUndefined()

    await expectInsertRefused(insertOf('size', `size: 'x'`))

    expect(await select(`SELECT * FROM "${SS}" WHERE pk = "pq-grammar-select" AND sk = "row-1"`)).toEqual([])
    expect(await select(`SELECT * FROM "${SS}" WHERE pk = 'pq-grammar-select' AND sk = 'row-1'`)).toEqual([selectRow])
  })

  // ── An unquoted word as a key of an INSERT literal ───────────────────

  // A key of the literal has to be a single-quoted string. An unquoted word is
  // refused whatever it is: a keyword of any clause, a literal, a function
  // name, a word that is reserved in an expression but not in PartiQL (`name`,
  // `status`), or a word that means nothing at all.
  it.each([
    'value', 'VALUE', 'values', 'where', 'table', 'count', 'select', 'from', 'not', 'update', 'set', 'delete',
    'and', 'in', 'null', 'true', 'missing', 'foo', 'name', 'status', 'begins_with',
  ])('%s as an unquoted key is refused and nothing is stored', async (word) => {
    await expectInsertRefused(insertOf(`key-${word}`, `${word}: 1`))
  })

  it('an unquoted key attribute name is refused like any other word', async () => {
    const key = { pk: { S: INSERTS }, sk: { S: 'key-pk' } }
    insertKeys.push(key)
    await expectDynamoError(
      () => ddb.send(new ExecuteStatementCommand({
        Statement: `INSERT INTO "${SS}" VALUE {pk: '${INSERTS}', 'sk': 'key-pk'}`,
      })),
      'ValidationException',
    )
    expect(await stored(SS, key)).toBeUndefined()
  })

  it('a double-quoted key is a name, not a string, and is refused', async () => {
    await expectInsertRefused(insertOf('key-double-quoted', `"value": 1`))
  })

  it('the same keywords in single quotes are ordinary keys', async () => {
    const insert = insertOf('key-quoted', `'value': 1, 'size': 2, 'select': 3`)
    expect(await inserted(insert)).toEqual({
      ...insert.key, value: { N: '1' }, size: { N: '2' }, select: { N: '3' },
    })
  })

  // ── An unquoted word as a value of an INSERT literal ─────────────────

  // Only true, false and null are values without quotes. Any other word is a
  // name, and a name is not a value an item can hold, at the top level of the
  // literal or anywhere inside it.
  // ported from aws-emulator-evaluation-suite: dynamodb/partiql-unquoted-non-literal-token-as-value-rejected
  it('an unquoted word as a top-level value is refused, where true is stored', async () => {
    await expectInsertRefused(insertOf('value-yes', `'flag': yes`))

    const control = insertOf('value-true', `'flag': true`)
    expect(await inserted(control)).toEqual({ ...control.key, flag: { BOOL: true } })
  })

  it.each([
    ['a map value', `'m': {'a': foo}`],
    ['the second value of a map', `'m': {'a': 1, 'b': foo}`],
    ['a value two maps down', `'m': {'a': {'b': foo}}`],
    ['a list element', `'l': [foo]`],
    ['the second element of a list', `'l': [1, foo]`],
    ['an element of a list in a list', `'l': [[foo]]`],
    ['an element of a list in a map', `'m': {'a': [foo]}`],
    ['a value of a map in a list', `'l': [{'a': foo}]`],
    ['the only member of a set', `'s': <<foo>>`],
    ['a member of a set after a string', `'s': <<'a', foo>>`],
    ['a key of a nested map', `'m': {foo: 1}`],
  ])('an unquoted word as %s is refused and nothing is stored', async (label, member) => {
    await expectInsertRefused(insertOf(`nested-${label}`, member))
  })

  it.each([
    ['a key of a nested map', `'m': {value: 1}`],
    ['a nested value', `'m': {'a': value}`],
    ['a list element', `'l': [value]`],
  ])('a keyword as %s is refused and nothing is stored', async (label, member) => {
    await expectInsertRefused(insertOf(`nested-keyword-${label}`, member))
  })

  it('a double-quoted name as a nested value is refused', async () => {
    await expectInsertRefused(insertOf('nested-double-quoted', `'m': {'a': "foo"}`))
  })

  // The control for the nested cases: the same shapes with quoted strings in
  // place of the bare word are stored.
  it('the same nested shapes holding quoted strings are stored', async () => {
    const insert = insertOf('nested-quoted', `'m': {'a': {'b': 'foo'}, 'c': ['foo']}, 'l': [[1, 'foo'], {'a': 'foo'}], 's': <<'foo'>>`)
    expect(await inserted(insert)).toEqual({
      ...insert.key,
      m: { M: { a: { M: { b: { S: 'foo' } } }, c: { L: [{ S: 'foo' }] } } },
      l: { L: [{ L: [{ N: '1' }, { S: 'foo' }] }, { M: { a: { S: 'foo' } } }] },
      s: { SS: ['foo'] },
    })
  })

  it('true, false and null are values at any depth, in either case', async () => {
    const insert = insertOf('nested-literals', `'m': {'a': true, 'b': TRUE}, 'l': [null, NULL, False]`)
    expect(await inserted(insert)).toEqual({
      ...insert.key,
      m: { M: { a: { BOOL: true }, b: { BOOL: true } } },
      l: { L: [{ NULL: true }, { NULL: true }, { BOOL: false }] },
    })
  })

  // ── The same attribute selected twice ────────────────────────────────

  // A select list is checked for repeats by the name each entry would come back
  // under, which for a path is its last step: `a.b` and `c.b` are both `b`. A
  // list element keeps its index in that name, so `l[0]` and `m[0]` differ. A
  // path and one of its own prefixes are refused as well.
  const selectFrom = (list: string) => `SELECT ${list} FROM "${SS}" WHERE pk = 'pq-grammar-select' AND sk = 'row-1'`

  it.each([
    'x, x', 'x, a, x', 'pk, pk', 'a, "a"', 'nosuch, nosuch', 'a.b, a.b', 'a.b, c.b', 'a.b, b', 'l[0], l[0]',
    'a, a.b', 'a.b, a', 'l, l[0]',
  ])('SELECT %s is refused', async (list) => {
    await expectDynamoError(
      () => ddb.send(new ExecuteStatementCommand({ Statement: selectFrom(list) })),
      'ValidationException',
    )
  })

  it('a repeated attribute is refused with no WHERE clause as well', async () => {
    await expectDynamoError(
      () => ddb.send(new ExecuteStatementCommand({ Statement: `SELECT x, x FROM "${SS}"` })),
      'ValidationException',
    )
  })

  // The controls: each of these differs from a refused list above by one name.
  it.each([
    ['x, a', { x: { N: '1' }, a: selectRow.a }],
    ['a.b, a.c', { b: { N: '1' }, c: { N: '2' } }],
    ['l[0], l[1]', { 'l[0]': { N: '1' }, 'l[1]': { N: '2' } }],
    ['l[0], m[0]', { 'l[0]': { N: '1' }, 'm[0]': { N: '3' } }],
    // Names are case-sensitive, and no attribute is called X.
    ['x, X', { x: { N: '1' } }],
  ])('SELECT %s names different attributes and runs', async (list, expected) => {
    expect(await select(selectFrom(list))).toEqual([expected])
  })
})
