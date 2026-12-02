import {
  BatchExecuteStatementCommand,
  ExecuteStatementCommand,
  ExecuteTransactionCommand,
  DynamoDBServiceException,
} from '@aws-sdk/client-dynamodb'
import { ddb } from '../../../src/client.js'
import { declinesPartiql, probeSupport, skipIfDeclined, SUPPORTED, type ProbeOutcome } from '../../../src/probe.js'
import { declareTables, hashTableDef, hashNTableDef, compositeTableDef, withBody, cleanupItems } from '../../../src/helpers.js'

declareTables(hashTableDef, hashNTableDef, compositeTableDef)

// Exact AWS strings for statements DynamoDB's PartiQL parser refuses, pinned
// against real AWS (eu-west-2, October 2026). tests/tier2/partiql/grammar.test.ts
// covers the accepted forms and asserts that nothing runs for the refused ones;
// this file pins the wording.
//
// Three shapes recur. A statement the parser can't read gets the "wasn't well
// formed" envelope, with a detail after the colon or, for a literal it cannot
// convert at all, nothing after it. A table alias has a message of its own with
// no envelope. A number literal that parses but breaks DynamoDB's number rules
// gets the ordinary number message with the path inside the value appended.
const NOT_WELL_FORMED = "Statement wasn't well formed, can't be processed: "
const LEFTOVER = `${NOT_WELL_FORMED}Unexpected token after expression`
const ALIASING = 'Aliasing is not supported'
const OVERFLOW = 'Number overflow. Attempting to store a number with magnitude larger than supported range'
const UNDERFLOW = 'Number underflow. Attempting to store a number with magnitude smaller than supported range'
const DIGITS = 'Attempting to store more than 38 significant digits in a Number'
const OVERLAPPING = 'Overlapping conditions with range keys are not supported in where clause'
const KEY_TYPE_MISMATCH = "Key attribute's data type should match its data type in table's schema: Key pk"
const BOOL_KEY = 'Key value must be of type S, N, or B. Key name: pk, Key type: BOOL'
const TUPLE_KEY = 'Tuple keys must be of type String. Actual type:'
// The refused INSERTs below write to this partition, each with a sort key of
// its own, so one a target wrongly accepts does not turn the next into a
// duplicate. Every key is removed in afterAll.
const INSERT_PK = 'pq-gr-msg-insert'

describe('PartiQL grammar - exact error messages', { tags: ['partiql', 'data-plane', 'negative-path'] }, () => {
  let supported = true
  let probe: ProbeOutcome = SUPPORTED
  const S = hashTableDef.name
  const N = hashNTableDef.name

  beforeAll(async () => {
    // The same canary the other PartiQL files run: a target signalling the
    // operation is unimplemented skips rather than failing every case.
    probe = await probeSupport(async () => {
      await ddb.send(new ExecuteStatementCommand({
        Statement: `SELECT * FROM "${S}" WHERE pk = 'partiql-grammar-canary'`,
      }))
    }, { declines: declinesPartiql })
    supported = probe.kind === 'supported'
  })

  beforeEach((ctx) => skipIfDeclined(ctx, probe))

  const insertKeys: { pk: { S: string }, sk: { S: string } }[] = []

  /** A sort key in INSERT_PK no other INSERT here uses, recorded for clean-up. */
  function insertSk(): string {
    const sk = `s${insertKeys.length}`
    insertKeys.push({ pk: { S: INSERT_PK }, sk: { S: sk } })
    return sk
  }

  afterAll(async () => {
    await cleanupItems(compositeTableDef.name, insertKeys)
  })

  /** Run a statement and hand back the exception it raises. */
  async function rejection(Statement: string, extra: Record<string, unknown> = {}) {
    try {
      await ddb.send(new ExecuteStatementCommand({ Statement, ...extra }))
      expect.unreachable('should have thrown')
      throw new Error('unreachable')
    } catch (err) {
      if (err instanceof DynamoDBServiceException) return err
      throw err
    }
  }

  async function expectMessage(Statement: string, message: string, extra: Record<string, unknown> = {}) {
    const err = await rejection(Statement, extra)
    expect(err.name).toBe('ValidationException')
    expect(err.message).toBe(message)
  }

  /**
   * An INSERT into the composite table with `member` written after the key.
   * `at(token)` is where DynamoDB reports `token` inside that member: line,
   * 1-based column and length. The column is counted on the statement as sent,
   * so it moves with the table name.
   */
  function insertWith(member: string) {
    const prefix = `INSERT INTO "${compositeTableDef.name}" VALUE {'pk': '${INSERT_PK}', 'sk': '${insertSk()}', `
    const at = (token: string, length = token.length) => {
      const index = member.indexOf(token)
      expect(index, `"${token}" in ${member}`).toBeGreaterThanOrEqual(0)
      return `1:${prefix.length + index + 1}:${length}`
    }
    return { statement: `${prefix}${member}}`, at }
  }

  // ── A token left over after a complete statement ──────────────────────

  it('a token after a SELECT WHERE clause - exact message', async () => {
    await expectMessage(`SELECT * FROM "${N}" WHERE pk = 1 foo`, LEFTOVER)
  })

  it('a number split from its exponent - exact message', async () => {
    await expectMessage(`SELECT * FROM "${N}" WHERE pk = 1 e5`, LEFTOVER)
  })

  it('a token after an INSERT item literal - exact message', async () => {
    await expectMessage(`INSERT INTO "${N}" VALUE {'pk': 970001} foo`, LEFTOVER)
  })

  it('a token after an UPDATE WHERE clause - exact message', async () => {
    await expectMessage(`UPDATE "${N}" SET a = 9 WHERE pk = 970002 foo`, LEFTOVER)
  })

  it('a token after a DELETE WHERE clause - exact message', async () => {
    await expectMessage(`DELETE FROM "${N}" WHERE pk = 970003 foo`, LEFTOVER)
  })

  it('a stray closing parenthesis - exact message', async () => {
    await expectMessage(`SELECT * FROM "${N}" WHERE pk = 1)`, LEFTOVER)
  })

  // ── ORDER BY in a place it cannot go ─────────────────────────────────

  it('ORDER BY on a DELETE - exact message', async () => {
    await expectMessage(`DELETE FROM "${N}" WHERE pk = 970004 ORDER BY pk`, LEFTOVER)
  })

  it('ORDER BY ahead of WHERE - exact message', async () => {
    await expectMessage(`SELECT * FROM "${N}" ORDER BY pk WHERE pk = 1`, LEFTOVER)
  })

  // ── Literals and comments the parser cannot read ─────────────────────

  it('an exponent that does not fit a 32-bit integer - nothing after the colon', async () => {
    await expectMessage(`SELECT * FROM "${N}" WHERE pk = 1e2147483648`, NOT_WELL_FORMED)
  })

  it('a far larger exponent - nothing after the colon', async () => {
    await expectMessage(`SELECT * FROM "${N}" WHERE pk = 1e99999999999`, NOT_WELL_FORMED)
  })

  it('an exponent that fits but leaves a scale that does not - nothing after the colon', async () => {
    // The scale is the digits written after the point less the exponent. Here
    // that is 1 + 2147483647, one more than a 32-bit integer holds, although
    // the exponent itself is in range.
    await expectMessage(`SELECT * FROM "${N}" WHERE pk = 1.5e-2147483647`, NOT_WELL_FORMED)
  })

  it('a hash comment - nothing after the colon', async () => {
    await expectMessage(`SELECT * FROM "${N}" WHERE pk = 1 # note`, NOT_WELL_FORMED)
  })

  it('an unterminated block comment - nothing after the colon', async () => {
    await expectMessage(`SELECT * FROM "${N}" WHERE pk = 1 /* note`, NOT_WELL_FORMED)
  })

  // ── Table aliases ────────────────────────────────────────────────────

  it('an alias on a SELECT - exact message', async () => {
    await expectMessage(`SELECT * FROM "${S}" t WHERE pk = 'x'`, ALIASING)
  })

  it('an AS alias on a SELECT - exact message', async () => {
    await expectMessage(`SELECT * FROM "${S}" AS t WHERE pk = 'x'`, ALIASING)
  })

  it('an alias on an UPDATE - exact message', async () => {
    await expectMessage(`UPDATE "${S}" t SET a = 3 WHERE pk = 'x'`, ALIASING)
  })

  it('an alias on a DELETE - exact message', async () => {
    await expectMessage(`DELETE FROM "${S}" t WHERE pk = 'x'`, ALIASING)
  })

  it('an alias on an INSERT is a leftover token - exact message', async () => {
    await expectMessage(`INSERT INTO "${S}" t VALUE {'pk': 'x'}`, LEFTOVER)
  })

  // ── Number literals that break DynamoDB's number rules ───────────────

  it('a WHERE literal above the largest number - exact message', async () => {
    await expectMessage(`SELECT * FROM "${N}" WHERE pk = 1e126`, `${OVERFLOW} under root`)
  })

  it('a WHERE literal below the smallest number - exact message', async () => {
    await expectMessage(`SELECT * FROM "${N}" WHERE pk = 1e-131`, `${UNDERFLOW} under root`)
  })

  it('a WHERE literal with 39 significant digits - exact message', async () => {
    await expectMessage(
      `SELECT * FROM "${N}" WHERE pk = 123456789012345678901234567890123456789`,
      `${DIGITS} under root`,
    )
  })

  it('an INSERT literal above the largest number - exact message', async () => {
    await expectMessage(`INSERT INTO "${N}" VALUE {'pk': 1e126}`, `${OVERFLOW} under root`)
  })

  it('an UPDATE SET literal below the smallest number - exact message', async () => {
    await expectMessage(`UPDATE "${N}" SET a = 1e-131 WHERE pk = 970005`, `${UNDERFLOW} under root`)
  })

  it('a literal inside a map names its path - exact message', async () => {
    await expectMessage(
      `INSERT INTO "${N}" VALUE {'pk': 970006, 'm': {'x': 1e126}}`,
      `${OVERFLOW} under root.x`,
    )
  })

  it('a literal inside a list names its index - exact message', async () => {
    await expectMessage(
      `INSERT INTO "${N}" VALUE {'pk': 970007, 'l': [1, 1e126]}`,
      `${OVERFLOW} under root[1]`,
    )
  })

  // ── A WHERE with nothing where a condition should start ─────────────

  it.each([
    ['WHERE at the end of a SELECT', `SELECT * FROM "${S}" WHERE`],
    ['WHERE then a semicolon', `SELECT * FROM "${S}" WHERE;`],
    ['WHERE then spaces', `SELECT * FROM "${S}" WHERE   `],
    ['WHERE after a projection', `SELECT pk FROM "${S}" WHERE`],
    ['WHERE at the end of an UPDATE', `UPDATE "${S}" SET a = 1 WHERE`],
    ['WHERE at the end of a DELETE', `DELETE FROM "${S}" WHERE`],
    ['WHERE NOT with nothing after it', `SELECT * FROM "${S}" WHERE NOT`],
    ['WHERE ( with nothing after it', `SELECT * FROM "${S}" WHERE (`],
    ['WHERE at the end, on a table that does not exist', `SELECT * FROM "${S}-never-created" WHERE`],
  ])('%s - exact message', async (_label, statement) => {
    await expectMessage(statement, `${NOT_WELL_FORMED}Unexpected term`)
  })

  it('a condition ending in AND - exact message', async () => {
    await expectMessage(`SELECT * FROM "${S}" WHERE pk = 'p1' AND`, `${NOT_WELL_FORMED}Missing right-hand side expression of infix operator`)
  })

  it('a condition ending in OR - exact message', async () => {
    await expectMessage(`SELECT * FROM "${S}" WHERE pk = 'p1' OR`, `${NOT_WELL_FORMED}Missing right-hand side expression of infix operator`)
  })

  it('WHERE followed by ORDER BY - exact message', async () => {
    await expectMessage(`SELECT * FROM "${S}" WHERE ORDER BY pk`, `${NOT_WELL_FORMED}Unexpected keyword`)
  })

  it('an empty WHERE in ExecuteTransaction - exact message', async () => {
    try {
      await ddb.send(new ExecuteTransactionCommand({ TransactStatements: [{ Statement: `SELECT * FROM "${S}" WHERE` }] }))
      expect.unreachable('should have thrown')
    } catch (err) {
      if (!(err instanceof DynamoDBServiceException)) throw err
      expect(err.name).toBe('ValidationException')
      expect(err.message).toBe(`Validation failed in TransactStatements[0]: ${NOT_WELL_FORMED}Unexpected term`)
    }
  })

  it('an empty WHERE in BatchExecuteStatement - exact message', async () => {
    const res = await ddb.send(new BatchExecuteStatementCommand({ Statements: [{ Statement: `SELECT * FROM "${S}" WHERE` }] }))
    expect(res.Responses).toHaveLength(1)
    expect(res.Responses![0].Error?.Code).toBe('ValidationError')
    expect(res.Responses![0].Error?.Message).toBe(`${NOT_WELL_FORMED}Unexpected term`)
  })

  // ── IS with a type name, and operators where a term should start ────

  it.each(['INT4', 'INT8', 'DOUBLE PRECISION', 'CHARACTER VARYING'])(
    'IS %s parses as a type test - exact message',
    async (type) => {
      // A bare expression statement is refused once it parses; the refusal
      // names the type test, so the type name was accepted.
      await expectMessage(`x IS ${type}`, 'Unsupported operation: IsType')
    },
  )

  it('IS with a name that is not a type, in a WHERE - exact message', async () => {
    await expectMessage(`SELECT * FROM "${S}" WHERE pk = 'a' AND x IS FOO`, `${NOT_WELL_FORMED}Expected type name`)
  })

  it('IS where a WHERE condition should start - exact message', async () => {
    await expectMessage(`SELECT * FROM "${S}" WHERE IS NULL`, `${NOT_WELL_FORMED}Unexpected operator`)
  })

  it('LIKE where a comparison operand should start - exact message', async () => {
    await expectMessage(`SELECT * FROM "${S}" WHERE pk = LIKE`, `${NOT_WELL_FORMED}Unexpected operator`)
  })

  // ── A statement that stops after DELETE FROM or SELECT ... FROM ─────

  it.each([
    ['DELETE FROM', 'DELETE FROM'],
    ['DELETE FROM then spaces', 'DELETE FROM   '],
    ['DELETE FROM then a semicolon', 'DELETE FROM;'],
    ['DELETE FROM then WHERE', "DELETE FROM WHERE pk = 'a'"],
  ])('%s with no table - exact message', async (_label, statement) => {
    await expectMessage(statement, `${NOT_WELL_FORMED}Expected identifier for simple path`)
  })

  it('SELECT * FROM with no table - exact message', async () => {
    await expectMessage('SELECT * FROM', `${NOT_WELL_FORMED}Unexpected term`)
  })

  // ── The FROM-first UPDATE form ───────────────────────────────────────

  it('FROM ... SET with no WHERE - exact message', async () => {
    await expectMessage(`FROM "${S}" SET c = 1`, 'Where clause does not contain a mandatory equality on all key attributes')
  })

  it('FROM ... REMOVE with no WHERE - exact message', async () => {
    await expectMessage(`FROM "${S}" REMOVE a`, 'Where clause does not contain a mandatory equality on all key attributes')
  })

  it('FROM ... WHERE on a non-key attribute ... SET - exact message', async () => {
    await expectMessage(`FROM "${S}" WHERE a = 1 SET c = 1`, 'Where clause does not contain a mandatory equality on all key attributes')
  })

  it('FROM ... SET with the WHERE after it - exact message', async () => {
    await expectMessage(`FROM "${S}" SET c = 1 WHERE pk = 'pq-ff-msg'`, LEFTOVER)
  })

  it('FROM ... SET ... WHERE ... SET - exact message', async () => {
    await expectMessage(`FROM "${S}" SET c = 1 WHERE pk = 'pq-ff-msg' SET d = 2`, LEFTOVER)
  })

  it('FROM ... WHERE ... SET on a table that does not exist - exact error', async () => {
    const err = await rejection(`FROM "${S}-never-created" WHERE pk = 'x' SET c = 1`)
    expect(err.name).toBe('ResourceNotFoundException')
    expect(err.message).toBe('Requested resource not found')
  })

  // ── OR branches that overlap on the sort key ─────────────────────────

  it.each([
    ['a non-key equality', "x = '1'"],
    ['a non-key <>', "x <> '1'"],
  ])('an OR branch with %s beside a sort-key branch - exact message', async (_label, condition) => {
    const C = compositeTableDef.name
    await expectMessage(
      `SELECT * FROM "${C}" WHERE pk = 'a' AND ${condition} OR pk = 'a' AND sk = '2'`,
      'Overlapping conditions with range keys are not supported in where clause',
    )
  })

  // Captured in eu-west-2 and us-east-1, 2026-11-03.
  it('OR branches whose sort-key ranges meet - exact message', async () => {
    const C = compositeTableDef.name
    await expectMessage(
      `SELECT * FROM "${C}" WHERE pk = 'a' AND (sk <= 'row-2' OR sk >= 'row-2')`,
      OVERLAPPING,
    )
  })

  it('an OR beside a sort-key equality with a non-key branch - exact message', async () => {
    // The non-key branch leaves the sort key unbounded, so it overlaps the
    // equality whatever the values.
    const C = compositeTableDef.name
    await expectMessage(`SELECT * FROM "${C}" WHERE pk = 'a' AND (sk = 'row-1' OR x = 3)`, OVERLAPPING)
  })

  // ── A negated sort-key term inside an OR filter ─────────────────────

  // Captured in eu-west-2 and us-east-1, 2026-11-03 and 2026-11-05.
  // A negated sort-key equality can't become a key condition, so it is left in
  // the filter, and a filter may not name a key attribute. The width of the
  // conjunction makes no difference.
  it.each([1, 2, 9])('%i (NOT sk = ... OR x = ...) pairs - exact message', async (width) => {
    const C = compositeTableDef.name
    const pairs = Array.from({ length: width }, (_, i) => `(NOT sk = 's${i}' OR x = ${i})`).join(' AND ')
    await expectMessage(
      `SELECT * FROM "${C}" WHERE pk = 'a' AND ${pairs}`,
      'Filter Expression can only contain non-primary key attributes: Primary key attribute: sk',
    )
  })

  // ── A partition key value of the wrong type ─────────────────────────

  // Captured in eu-west-2 and us-east-1, 2026-11-03 and 2026-11-05.
  it('a string partition key given the same number twice - exact message', async () => {
    const C = compositeTableDef.name
    await expectMessage(`SELECT * FROM "${C}" WHERE pk = 1 AND pk = 1.0`, KEY_TYPE_MISMATCH)
  })

  it('a string partition key given one number - exact message', async () => {
    const C = compositeTableDef.name
    await expectMessage(`SELECT * FROM "${C}" WHERE pk = 1`, KEY_TYPE_MISMATCH)
  })

  // A boolean can't be a key of any table, so the message names the key types
  // rather than this table's schema.
  it('a partition key given a boolean - exact message', async () => {
    const C = compositeTableDef.name
    await expectMessage(`SELECT * FROM "${C}" WHERE pk = true`, BOOL_KEY)
  })

  it('a partition key given a boolean beside two sort-key equalities - exact message', async () => {
    const C = compositeTableDef.name
    await expectMessage(`SELECT * FROM "${C}" WHERE pk = true AND (sk = 'row-1' OR sk = 'row-2')`, BOOL_KEY)
  })

  // ── ORDER BY over OR branches that each name the partition key ──────

  // Captured in eu-west-2 and us-east-1, 2026-11-03 and 2026-11-05.
  // Two branches on one partition with no sort-key condition each cover the
  // whole sort-key range, so they overlap. A literal and a parameter naming the
  // same value count as the same partition.
  it('ORDER BY over two branches on one partition - exact message', async () => {
    const C = compositeTableDef.name
    await expectMessage(
      `SELECT * FROM "${C}" WHERE (pk = 'a' AND x = 1) OR (pk = 'a' AND x = 2) ORDER BY sk DESC`,
      OVERLAPPING,
    )
  })

  it('ORDER BY over a literal branch and a parameter branch on one partition - exact message', async () => {
    const C = compositeTableDef.name
    await expectMessage(
      `SELECT * FROM "${C}" WHERE (pk = 'a' AND x = 1) OR (pk = ? AND x = 2) ORDER BY sk`,
      OVERLAPPING,
      { Parameters: [{ S: 'a' }] },
    )
  })

  it('ORDER BY on the sort key over two partitions - exact message', async () => {
    const C = compositeTableDef.name
    await expectMessage(
      `SELECT * FROM "${C}" WHERE (pk = 'a' AND x = 1) OR (pk = 'b' AND x = 2) ORDER BY sk`,
      'Must have hash key in ORDER BY clause when more than one hash key condition specified in WHERE clause.',
    )
  })

  // ── ExecuteStatement's Limit ────────────────────────────────────────

  // Captured in 33 regions, 2026-11-05. Every region gives the same string,
  // envelope included, so the whole message is pinned.
  it.each([0, -1])('a Limit of %i - exact message', async (limit) => {
    await expectMessage(
      `SELECT * FROM "${S}" WHERE pk = 'a'`,
      `1 validation error detected: Value '${limit}' at 'limit' failed to satisfy constraint: Member must have value greater than or equal to 1`,
      { Limit: limit },
    )
  })

  // Captured in eu-west-2 and us-east-1, 2026-11-05. The SDK won't send a
  // string Limit, so the body is written by hand.
  it('a Limit sent as a string - exact error', async () => {
    const Statement = `SELECT * FROM "${S}" WHERE pk = 'a'`
    try {
      await ddb.send(withBody(new ExecuteStatementCommand({ Statement }), { Statement, Limit: '2' }))
      expect.unreachable('should have thrown')
    } catch (err) {
      if (!(err instanceof DynamoDBServiceException)) throw err
      expect(err.name).toBe('SerializationException')
      expect(err.message).toBe('STRING_VALUE cannot be converted to Integer')
    }
  })

  // ── An unquoted word as a key of an INSERT literal ──────────────────

  // Captured in eu-west-2 and us-west-2, 2026-11-30, as is everything from here
  // to the end of the file.
  //
  // A key of the literal has to be a single-quoted string. A word the parser
  // knows as a keyword stops it, with the message for the clause that keyword
  // would begin.
  // ported from aws-emulator-evaluation-suite: dynamodb/execute-statement-quoting-rules
  it('a single-quoted table name and an unquoted size key - exact messages', async () => {
    const C = compositeTableDef.name
    await expectMessage(
      `INSERT INTO '${C}' VALUE {'pk': '${INSERT_PK}', 'sk': '${insertSk()}'}`,
      `${NOT_WELL_FORMED}Expected identifier for simple path`,
    )
    await expectMessage(insertWith(`size: 'x'`).statement, `${NOT_WELL_FORMED}Unexpected keyword`)
  })

  it.each([
    ['value', 'Unexpected keyword'],
    ['values', 'Expected LEFT_PAREN for row value constructor'],
    ['select', 'Unexpected term'],
    ['update', 'Expected identifier for simple path'],
    ['delete', 'Expected FROM after DELETE'],
    ['and', 'Unexpected operator'],
    ['date', 'Expected date string followed by the keyword DATE, found SYMBOL'],
    ['time', 'Expected time string followed by the keyword TIME OR TIME WITH TIME ZONE, found SYMBOL'],
    ['cast', 'Missing left parenthesis after cast'],
  ])('the keyword %s as an unquoted INSERT key - exact message', async (word, detail) => {
    await expectMessage(insertWith(`${word}: 1`).statement, `${NOT_WELL_FORMED}${detail}`)
  })

  // Any other word parses as a name, and true, false, null, missing and a
  // number parse as values. Each is refused as a key that is not a string, with
  // its type and the position of its token.
  it.each([
    ['null', 'NULL'],
    ['true', 'BOOL'],
    ['false', 'BOOL'],
    ['missing', 'Missing'],
    ['foo', 'Id'],
    ['1', 'INT'],
  ])('%s as an unquoted INSERT key - exact message', async (word, type) => {
    const insert = insertWith(`${word}: 1`)
    await expectMessage(insert.statement, `${TUPLE_KEY} ${type} under root at ${insert.at(word)}`)
  })

  it('a double-quoted INSERT key - exact message, its length counting the quotes', async () => {
    const insert = insertWith(`"value": 1`)
    await expectMessage(insert.statement, `${TUPLE_KEY} Id under root at ${insert.at('"value"')}`)
  })

  it('an unquoted pk as the first INSERT key - exact message', async () => {
    const head = `INSERT INTO "${compositeTableDef.name}" VALUE {`
    await expectMessage(
      `${head}pk: '${INSERT_PK}', 'sk': '${insertSk()}'}`,
      `${TUPLE_KEY} Id under root at 1:${head.length + 1}:2`,
    )
  })

  // ── An unquoted word as a value of an INSERT literal ────────────────

  // Only true, false and null are values without quotes. At the top level of
  // the literal the message names the word itself; further in it names the kind
  // of token and the path to it from the attribute's value.
  // ported from aws-emulator-evaluation-suite: dynamodb/partiql-unquoted-non-literal-token-as-value-rejected
  it('an unquoted word as a top-level INSERT value - exact message', async () => {
    const insert = insertWith(`'flag': yes`)
    await expectMessage(insert.statement, `Unsupported data type: yes under key root at ${insert.at('yes')}`)
  })

  it('a double-quoted name as a top-level INSERT value - exact message', async () => {
    // The message names foo without its quotes, but the length counts them.
    const insert = insertWith(`'flag': "foo"`)
    await expectMessage(insert.statement, `Unsupported data type: foo under key root at ${insert.at('"foo"')}`)
  })

  it.each([
    ['a map value', `'m': {'a': foo}`, 'root.a'],
    ['a second map value', `'m': {'a': 1, 'b': foo}`, 'root.b'],
    ['a value two maps down', `'m': {'a': {'b': foo}}`, 'root.a.b'],
    ['a list element', `'l': [foo]`, 'root[0]'],
    ['a second list element', `'l': [1, foo]`, 'root[1]'],
    ['a list element in a list', `'l': [[foo]]`, 'root[0][0]'],
    ['a list element in a map', `'m': {'a': [foo]}`, 'root.a[0]'],
    ['a map value in a list', `'l': [{'a': foo}]`, 'root[0].a'],
  ])('an unquoted word as %s - exact message', async (_label, member, path) => {
    const insert = insertWith(member)
    await expectMessage(insert.statement, `Unsupported data type: Id under key ${path} at ${insert.at('foo')}`)
  })

  it.each([
    // A double-quoted name is an Id like a bare one, its length counting the quotes.
    ['a double-quoted name', `'m': {'a': "foo"}`, 'Id', '"foo"', 5],
    // The position covers the first step of the path only.
    ['a dotted path', `'m': {'a': foo.bar}`, 'Path', 'foo.bar', 3],
    ['missing', `'m': {'a': missing}`, 'Missing', 'missing', 7],
  ])('%s as a map value - exact message', async (_label, member, kind, token, length) => {
    const insert = insertWith(member)
    await expectMessage(insert.statement, `Unsupported data type: ${kind} under key root.a at ${insert.at(token, length)}`)
  })

  it('a parameter as a map value - exact message', async () => {
    // Refused even with a value supplied for it.
    const insert = insertWith(`'m': {'a': ?}`)
    await expectMessage(
      insert.statement,
      `Unsupported data type: Parameter under key root.a at ${insert.at('?')}`,
      { Parameters: [{ S: 'param' }] },
    )
  })

  // A word as the only member of a set is refused with a message about sets.
  // After a string it is refused as a value, under the set itself rather than
  // an index into it.
  it('an unquoted word as the only member of a set - exact message', async () => {
    const insert = insertWith(`'s': <<foo>>`)
    await expectMessage(
      insert.statement,
      `Unsupported data type in Bag. DynamoDB only supports either numbers or strings in bags at ${insert.at('foo')}`,
    )
  })

  it('an unquoted word after a string in a set - exact message', async () => {
    const insert = insertWith(`'s': <<'a', foo>>`)
    await expectMessage(insert.statement, `Unsupported data type: Id under key root at ${insert.at('foo')}`)
  })

  it('an unquoted word as a key of a nested map - exact message', async () => {
    const insert = insertWith(`'m': {foo: 1}`)
    await expectMessage(insert.statement, `${TUPLE_KEY} Id under root at ${insert.at('foo')}`)
  })

  // ── A select list that names an attribute twice ────────────────────

  // Entries are compared by the name each would come back under, which for a
  // path is its last step and for a list element keeps the index. A path beside
  // its own prefix is refused as an overlap, naming the later entry first.
  const selectList = (list: string) =>
    `SELECT ${list} FROM "${compositeTableDef.name}" WHERE pk = 'a' AND sk = 'b'`

  it.each([
    ['a, a', 'a'],
    ['a, "a"', 'a'],
    ['a.b, c.b', 'b'],
    ['l[0], l[0]', 'l[0]'],
  ])('SELECT %s repeats a name - exact message', async (list, name) => {
    await expectMessage(selectList(list), `Duplicate identifiers in select clause: ${name}`)
  })

  it.each([
    ['a, a.b', '[a, b]', '[a]'],
    ['a.b, a', '[a]', '[a, b]'],
    ['l, l[0]', '[l, [0]]', '[l]'],
  ])('SELECT %s overlaps - exact message', async (list, one, two) => {
    await expectMessage(
      selectList(list),
      `Two document paths overlap with each other; must remove or rewrite one of these paths; path one: ${one}, path two: ${two}`,
    )
  })

  it('SELECT *, x - exact message', async () => {
    await expectMessage(
      selectList('*, x'),
      `${NOT_WELL_FORMED}Other expressions may not be present in the select list when '*' is used without dot notation.`,
    )
  })
})
