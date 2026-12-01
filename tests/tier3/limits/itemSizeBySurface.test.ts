// Kept on one line on purpose: the tag-coverage guard skips an import's opening
// line only, so a marker symbol on a continuation line reads as the whole file
// sending that command. See scripts/lib/tag-content.mjs.
import { BatchExecuteStatementCommand, ExecuteStatementCommand, ExecuteTransactionCommand } from '@aws-sdk/client-dynamodb'
import {
  BatchWriteItemCommand,
  GetItemCommand,
  PutItemCommand,
  TransactWriteItemsCommand,
  TransactionCanceledException,
  UpdateItemCommand,
} from '@aws-sdk/client-dynamodb'
import type { AttributeValue } from '@aws-sdk/client-dynamodb'
import { ddb } from '../../../src/client.js'
import { isUnsupportedFault, skipUnlessSupported } from '../../../src/infra.js'
import {
  itemSizeTableDef,
  itemSizeCompositeTableDef,
  longKeyNameTableDef,
  cleanupItems,
  declareTables,
  expectDynamoError,
} from '../../../src/helpers.js'
import {
  MAX_ITEM_BYTES,
  asciiOfBytes,
  attributeValueBytes,
  itemBytes,
  itemOfBytes,
  utf8Bytes,
} from '../../../src/item-size.js'

declareTables(itemSizeTableDef, itemSizeCompositeTableDef, longKeyNameTableDef)

// Seven write surfaces reach the 400KB gate. Captured against eu-west-2 on
// 2026-08-18 by bisecting each surface's ceiling and reading the accepted item
// back, so every figure below is a stored size rather than a predicted one.
// UpdateItem was re-measured on 2026-11-21.
//
// All seven cap the finished item at exactly 409,600, key included. UpdateItem,
// and an Update inside TransactWriteItems, also size what the update
// expression's SET and ADD clauses are given, which can refuse a statement
// whose finished item is small; see the note above the UpdateItem describes.
// UpdateItem's legacy AttributeUpdates is sized the same way. PartiQL UPDATE is
// not.
//
// The reporting split follows whether the size can be known from the request
// alone. A put's can, so a transacted Put over the limit is a plain
// ValidationException raised before the transaction opens. So can an update
// expression's own size, and a transacted Update over that limit is refused
// the same way. The finished item of an update depends on the stored item, so
// a transacted Update over the finished-item cap can only fail once the
// transaction is running and surfaces as a cancellation. That is an outcome
// rather than wording, and an engine validating everything up front diverges
// on it.
//
// The wording split is coarser: the put path says the item has exceeded the
// size, the update path says the item *to update* has. Asserted on the
// distinguishing clause rather than the whole string, which
// tests/tier3/error-messages/ owns.
const TABLE = itemSizeTableDef.name
const PUT_WORDING = 'Item size has exceeded the maximum allowed size'
const UPDATE_WORDING = 'Item size to update has exceeded the maximum allowed size'

const PREFIX = 'lim-surface-'
const keysToClean: Record<string, AttributeValue>[] = []
const compositeKeysToClean: Record<string, AttributeValue>[] = []
const longKeyNameKeysToClean: Record<string, AttributeValue>[] = []

afterAll(async () => {
  await cleanupItems(TABLE, keysToClean)
  await cleanupItems(itemSizeCompositeTableDef.name, compositeKeysToClean)
  await cleanupItems(longKeyNameTableDef.name, longKeyNameKeysToClean)
})

function key(id: string) {
  const k = { pk: { S: `${PREFIX}${id}` } }
  keysToClean.push(k)
  return k
}

/**
 * An item on this table measuring exactly `bytes`, key included.
 *
 * itemOfBytes throws unless it landed on the target, which is the guard the
 * capture learned the hard way: a fixture built to a length it did not reach
 * makes every measurement downstream wrong in a way that reads as a finding
 * about DynamoDB rather than about the fixture.
 */
const sizedItem = (k: Record<string, AttributeValue>, bytes: number) =>
  itemOfBytes(bytes, k, 'p')

/** The stored size, read back rather than predicted. */
async function storedBytes(k: Record<string, AttributeValue>): Promise<number> {
  const got = await ddb.send(
    new GetItemCommand({ TableName: TABLE, Key: k, ConsistentRead: true }),
  )
  expect(got.Item).toBeDefined()
  return itemBytes(got.Item as Record<string, AttributeValue>)
}

// no negative-path: acceptance-mixed (asserts accepted and rejected cases)
describe('Item size limit by surface — BatchWriteItem', { tags: ['batch', 'data-plane'] }, () => {
  async function write(k: Record<string, AttributeValue>, bytes: number) {
    await ddb.send(new BatchWriteItemCommand({
      RequestItems: { [TABLE]: [{ PutRequest: { Item: sizedItem(k, bytes) } }] },
    }))
  }

  it('accepts an item of exactly 409,600 bytes', async () => {
    const k = key('bwi-at')
    await write(k, MAX_ITEM_BYTES)
    expect(await storedBytes(k)).toBe(MAX_ITEM_BYTES)
  })

  it('refuses it one byte over, with the put wording', async () => {
    await expectDynamoError(
      () => write(key('bwi-over'), MAX_ITEM_BYTES + 1),
      'ValidationException',
      PUT_WORDING,
    )
  })
})

// no negative-path: acceptance-mixed (asserts accepted and rejected cases)
describe('Item size limit by surface — PartiQL', { tags: ['partiql', 'data-plane'] }, () => {
  let supported = true

  beforeAll(async () => {
    try {
      await ddb.send(new ExecuteStatementCommand({
        Statement: `SELECT * FROM "${TABLE}" WHERE pk = 'size-canary'`,
      }))
    } catch (e: unknown) {
      if (isUnsupportedFault(e) || (e instanceof Error && e.name === 'UnrecognizedClientException')) {
        supported = false
      }
    }
  })

  beforeEach(({ skip }) => { if (!supported) skip() })

  async function insert(k: Record<string, AttributeValue>, bytes: number) {
    const item = sizedItem(k, bytes)
    await ddb.send(new ExecuteStatementCommand({
      Statement: `INSERT INTO "${TABLE}" VALUE {'pk': ?, 'p': ?}`,
      Parameters: [k.pk, item.p],
    }))
  }

  /** Seed a small row, then grow it to `bytes` with an UPDATE. */
  async function updateTo(k: Record<string, AttributeValue>, bytes: number) {
    await ddb.send(new PutItemCommand({ TableName: TABLE, Item: { ...k } }))
    const item = sizedItem(k, bytes)
    await ddb.send(new ExecuteStatementCommand({
      Statement: `UPDATE "${TABLE}" SET p = ? WHERE pk = ?`,
      Parameters: [item.p, k.pk],
    }))
  }

  it('INSERT accepts an item of exactly 409,600 bytes', async () => {
    const k = key('pql-ins-at')
    await insert(k, MAX_ITEM_BYTES)
    expect(await storedBytes(k)).toBe(MAX_ITEM_BYTES)
  })

  it('INSERT refuses it one byte over, with the put wording', async () => {
    await expectDynamoError(
      () => insert(key('pql-ins-over'), MAX_ITEM_BYTES + 1),
      'ValidationException',
      PUT_WORDING,
    )
  })

  it('UPDATE accepts a finished item of exactly 409,600 bytes', async () => {
    const k = key('pql-upd-at')
    await updateTo(k, MAX_ITEM_BYTES)
    expect(await storedBytes(k)).toBe(MAX_ITEM_BYTES)
  })

  it('UPDATE refuses it one byte over, with the update wording', async () => {
    await expectDynamoError(
      () => updateTo(key('pql-upd-over'), MAX_ITEM_BYTES + 1),
      'ValidationException',
      UPDATE_WORDING,
    )
  })
})

// no negative-path: acceptance-mixed (asserts accepted and rejected cases)
describe('Item size limit by surface — TransactWriteItems', { tags: ['transactions', 'data-plane'] }, () => {
  skipUnlessSupported(() => ddb.send(new TransactWriteItemsCommand({ TransactItems: [] })))

  async function transactPut(k: Record<string, AttributeValue>, bytes: number) {
    await ddb.send(new TransactWriteItemsCommand({
      TransactItems: [{ Put: { TableName: TABLE, Item: sizedItem(k, bytes) } }],
    }))
  }

  async function transactUpdate(k: Record<string, AttributeValue>, bytes: number) {
    const item = sizedItem(k, bytes)
    await ddb.send(new TransactWriteItemsCommand({
      TransactItems: [{
        Update: {
          TableName: TABLE,
          Key: { ...k },
          UpdateExpression: 'SET p = :p',
          ExpressionAttributeValues: { ':p': item.p },
        },
      }],
    }))
  }

  /** Assert a cancellation carrying `reason`, rather than an up-front rejection. */
  async function expectCancelledFor(fn: () => Promise<unknown>, reason: string) {
    try {
      await fn()
      expect.unreachable('should have thrown')
    } catch (e: unknown) {
      expect(e).toBeInstanceOf(TransactionCanceledException)
      const cancelled = e as TransactionCanceledException
      expect(cancelled.name).toBe('TransactionCanceledException')
      expect(cancelled.CancellationReasons?.[0]?.Code).toBe('ValidationError')
      expect(cancelled.CancellationReasons?.[0]?.Message).toContain(reason)
    }
  }

  it('a Put accepts an item of exactly 409,600 bytes', async () => {
    const k = key('txn-put-at')
    await transactPut(k, MAX_ITEM_BYTES)
    expect(await storedBytes(k)).toBe(MAX_ITEM_BYTES)
  })

  // A put's size is knowable from the request, so it never reaches the
  // transaction. An engine deferring every check to execution reports a
  // cancellation here and diverges.
  it('a Put one byte over raises ValidationException, not a cancellation', async () => {
    await expectDynamoError(
      () => transactPut(key('txn-put-over'), MAX_ITEM_BYTES + 1),
      'ValidationException',
      PUT_WORDING,
    )
  })

  it('an Update accepts a finished item of exactly 409,600 bytes', async () => {
    const k = key('txn-upd-at')
    await transactUpdate(k, MAX_ITEM_BYTES)
    expect(await storedBytes(k)).toBe(MAX_ITEM_BYTES)
  })

  // The mirror of the Put case. An update's size depends on the stored item, so
  // it can only fail once the transaction is running.
  it('an Update one byte over surfaces as a cancellation, with the update wording', async () => {
    await expectCancelledFor(
      () => transactUpdate(key('txn-upd-over'), MAX_ITEM_BYTES + 1),
      UPDATE_WORDING,
    )
  })

  // The split is about which action it is, not about whether a merge was
  // needed: a fresh key answers the same way as a row that already exists.
  it('answers the same way for a fresh key and for an existing row', async () => {
    const existing = key('txn-upd-existing')
    await ddb.send(new PutItemCommand({
      TableName: TABLE, Item: { ...existing, p: { S: 'small' } },
    }))
    await expectCancelledFor(
      () => transactUpdate(existing, MAX_ITEM_BYTES + 1),
      UPDATE_WORDING,
    )
  })
})

// ── UpdateItem ────────────────────────────────────────────────────────────────
//
// UpdateItem answers to two limits, and refuses whichever it breaks with the
// update wording:
//
//   finished item                                                   <= 409600
//   sum over SET and ADD clauses of (target path names + values given)  <= 409600
//
// The first is the cap every surface above applies: the item as stored, key and
// untouched attributes included. It does not move with the statement's shape: a
// second clause, a REMOVE, an ADD, a DELETE, a function, a document path or the
// value's type adds nothing of its own.
//
// The second sizes what the statement's SET and ADD clauses are given. For each
// clause it counts every attribute name in the target path, with any alias
// resolved and a list index free, plus each value operand, once for every use.
// A value is counted as it is given rather than as it lands: the list handed to
// list_append with its own three bytes, the number added rather than the sum.
// It does not count the key, an operand path or the value read through it, a
// placeholder's name, a REMOVE or DELETE clause, or a value used only in the
// condition. So a statement can be refused while the item it would leave stays
// tiny, which is what `SET c = if_not_exists(c, :v)` on an item already holding
// `c` shows. It is checked before the ConditionExpression (see the describe
// on the condition).
//
// An Update inside TransactWriteItems answers to the same statement limit, to
// the byte, and so do AttributeUpdates' PUT and ADD actions. A PartiQL UPDATE
// does not, on any of its three routes: there only the finished item is
// capped (see the PartiQL describe at the end).
//
// Measured against eu-west-2 on 2026-11-21 by bisection, with every accepted
// item read back. Until the week before, UpdateItem sized the statement
// differently: the key was left out of the figure and every clause carried a
// fixed charge, so at a short key the ceiling sat below 409,600. The
// 2026-11-21 ground-truth sweep found every region that answered storing the
// writes that rule refused. Measured again in eu-west-2 and us-west-2 on
// 2026-11-30, by bisection at a one-byte and at a 100-byte key, across the
// statement shapes the describes below name: both regions gave the same figure
// for every shape.

/** A list's own bytes over its elements', as the 2026-10-09 capture measured. */
const listBytes = (...elements: number[]) => 3 + elements.length + elements.reduce((a, b) => a + b, 0)

/**
 * A value's bytes, documents and sets included. `attributeValueBytes` stops at
 * S, N and B. The rest were measured through the PutItem gate in eu-west-2 and
 * us-west-2 on 2026-11-30: BOOL and NULL cost 1, a string set costs its
 * elements and nothing more, a list costs 3 plus 1 for each element, and a map
 * 3 plus 1 and the entry's name for each entry.
 */
function documentBytes(value: AttributeValue): number {
  if (value.BOOL !== undefined || value.NULL !== undefined) return 1
  if (value.SS !== undefined) return value.SS.reduce((total, element) => total + utf8Bytes(element), 0)
  if (value.L !== undefined) return value.L.reduce((total, element) => total + 1 + documentBytes(element), 3)
  if (value.M !== undefined) {
    return Object.entries(value.M).reduce((total, [name, entry]) => total + utf8Bytes(name) + 1 + documentBytes(entry), 3)
  }
  return attributeValueBytes(value)
}

/** An item's size with document and set attributes counted. */
const documentItemBytes = (item: Record<string, AttributeValue>) =>
  Object.entries(item).reduce((total, [name, value]) => total + utf8Bytes(name) + documentBytes(value), 0)

/** An item with its string sets in a fixed order, which a read does not promise. */
const withSortedSets = (item: Record<string, AttributeValue>): Record<string, AttributeValue> =>
  Object.fromEntries(
    Object.entries(item).map(([name, value]) => [name, value.SS !== undefined ? { SS: [...value.SS].sort() } : value]),
  )

const readItem = async (k: Record<string, AttributeValue>): Promise<Record<string, AttributeValue>> => {
  const got = await ddb.send(new GetItemCommand({ TableName: TABLE, Key: { ...k }, ConsistentRead: true }))
  expect(got.Item).toBeDefined()
  return got.Item as Record<string, AttributeValue>
}

const updateItem = (
  table: string,
  k: Record<string, AttributeValue>,
  expression: string,
  values?: Record<string, AttributeValue>,
  names?: Record<string, string>,
) => ddb.send(new UpdateItemCommand({
  TableName: table,
  Key: { ...k },
  UpdateExpression: expression,
  ExpressionAttributeValues: values,
  ExpressionAttributeNames: names,
}))

/**
 * Confirm `SET b = :pad` stores a finished item of exactly 409,600 at the first
 * key and refuses one byte more at the second, then read the stored item back
 * so the figure rests on a stored size rather than on the arithmetic.
 */
async function finishedItemCapHolds(
  table: string,
  keys: { accepted: Record<string, AttributeValue>; refused: Record<string, AttributeValue> },
  untouched: Record<string, AttributeValue> = {},
): Promise<void> {
  const send = async (k: Record<string, AttributeValue>, bytes: number) => {
    if (Object.keys(untouched).length > 0) {
      await ddb.send(new PutItemCommand({ TableName: table, Item: { ...k, ...untouched } }))
    }
    const padding = bytes - itemBytes(k) - itemBytes(untouched) - utf8Bytes('b')
    await updateItem(table, k, 'SET b = :pad', { ':pad': { S: asciiOfBytes(padding) } })
  }

  await send(keys.accepted, MAX_ITEM_BYTES)
  const stored = await ddb.send(new GetItemCommand({ TableName: table, Key: { ...keys.accepted }, ConsistentRead: true }))
  expect(itemBytes(stored.Item as Record<string, AttributeValue>)).toBe(MAX_ITEM_BYTES)

  await expectDynamoError(() => send(keys.refused, MAX_ITEM_BYTES + 1), 'ValidationException', UPDATE_WORDING)
}

// no negative-path: acceptance-mixed (asserts accepted and rejected cases)
describe('Item size limit by surface — UpdateItem sizes the finished item', { tags: ['update-item', 'data-plane'] }, () => {
  const pair = (id: string) => ({ accepted: key(`upd-${id}-at`), refused: key(`upd-${id}-over`) })

  it('caps at exactly 409,600 at a one-byte key', async () => {
    const keys = { accepted: { pk: { S: 'K' } }, refused: { pk: { S: 'L' } } }
    keysToClean.push(keys.accepted, keys.refused)
    await finishedItemCapHolds(TABLE, keys)
  })

  it.each([100, 1_024])('caps at exactly 409,600 with a %i-byte key value', async (length) => {
    const keys = pair(`long-${length}`)
    for (const k of [keys.accepted, keys.refused]) k.pk.S = k.pk.S.padEnd(length, 'k').slice(0, length)
    expect(keys.accepted.pk.S).toHaveLength(length)
    await finishedItemCapHolds(TABLE, keys)
  })

  it('counts a long key name as it counts a key value', async () => {
    const keys = { accepted: { partitionKeyName: { S: 'v' } }, refused: { partitionKeyName: { S: 'w' } } }
    longKeyNameKeysToClean.push(keys.accepted, keys.refused)
    await finishedItemCapHolds(longKeyNameTableDef.name, keys)
  })

  it('counts a sort key', async () => {
    const keys = { accepted: { pk: { S: 'S' }, sk: { S: 'a' } }, refused: { pk: { S: 'T' }, sk: { S: 'a' } } }
    compositeKeysToClean.push(keys.accepted, keys.refused)
    await finishedItemCapHolds(itemSizeCompositeTableDef.name, keys)
  })

  it('counts an attribute the statement leaves alone', async () => {
    const keys = { accepted: { pk: { S: 'U' } }, refused: { pk: { S: 'V' } } }
    keysToClean.push(keys.accepted, keys.refused)
    await finishedItemCapHolds(TABLE, keys, { u: { S: 'y'.repeat(999) } })
  })

  it('caps a SET through a list index at the same finished item', async () => {
    const accepted = { pk: { S: 'D' } }
    const refused = { pk: { S: 'E' } }
    keysToClean.push(accepted, refused)
    // The list holds one element before and after, so its own bytes are fixed
    // and only the element's padding moves.
    const padding = (k: Record<string, AttributeValue>) => MAX_ITEM_BYTES - itemBytes(k) - utf8Bytes('d') - listBytes(0)
    const send = async (k: Record<string, AttributeValue>, bytes: number) => {
      await ddb.send(new PutItemCommand({ TableName: TABLE, Item: { ...k, d: { L: [{ S: 'x' }] } } }))
      await updateItem(TABLE, k, 'SET d[0] = :pad', { ':pad': { S: asciiOfBytes(bytes) } })
    }

    await send(accepted, padding(accepted))
    const stored = await ddb.send(new GetItemCommand({ TableName: TABLE, Key: { ...accepted }, ConsistentRead: true }))
    expect(stored.Item?.d?.L?.[0]?.S).toHaveLength(padding(accepted))

    await expectDynamoError(() => send(refused, padding(refused) + 1), 'ValidationException', UPDATE_WORDING)
  })

  it('caps a SET through a nested path at the same finished item', async () => {
    const accepted = { pk: { S: 'F' } }
    const refused = { pk: { S: 'G' } }
    keysToClean.push(accepted, refused)
    // A map's bytes are not captured, so the threshold is taken from the plain
    // SET of the same document and the path form must agree with it exactly.
    // While bisecting, any size refusal counts: near the top of the window the
    // whole map is refused as a value in its own right, with the value wording.
    // Anything else is retried, so a throttled write is not read as a refusal.
    const wholeMap = (bytes: number) => ({ M: { leaf: { S: asciiOfBytes(bytes) } } })
    const sizeRefused = async (run: () => Promise<unknown>): Promise<boolean> => {
      for (let attempt = 0; ; attempt++) {
        try {
          await run()
          return false
        } catch (e: unknown) {
          const err = e as { name?: string; message?: string }
          if (err.name === 'ValidationException' && /Item size/.test(err.message ?? '')) return true
          if (attempt === 4) throw e
          await new Promise((r) => setTimeout(r, 400 * (attempt + 1)))
        }
      }
    }
    let low = MAX_ITEM_BYTES - 256
    let high = MAX_ITEM_BYTES
    expect(await sizeRefused(() => updateItem(TABLE, accepted, 'SET d = :m', { ':m': wholeMap(low) })), 'the low end').toBe(false)
    expect(await sizeRefused(() => updateItem(TABLE, accepted, 'SET d = :m', { ':m': wholeMap(high) })), 'the high end').toBe(true)
    while (high - low > 1) {
      const mid = Math.floor((low + high) / 2)
      if (await sizeRefused(() => updateItem(TABLE, accepted, 'SET d = :m', { ':m': wholeMap(mid) }))) high = mid
      else low = mid
    }

    for (const k of [accepted, refused]) await updateItem(TABLE, k, 'SET d = :m', { ':m': wholeMap(1) })
    const throughPath = (k: Record<string, AttributeValue>, bytes: number) =>
      updateItem(TABLE, k, 'SET d.#leaf = :pad', { ':pad': { S: asciiOfBytes(bytes) } }, { '#leaf': 'leaf' })
    await throughPath(accepted, low)
    await expectDynamoError(() => throughPath(refused, low + 1), 'ValidationException', UPDATE_WORDING)
  })
})

// no negative-path: acceptance-mixed (asserts accepted and rejected cases)
describe('Item size limit by surface — UpdateItem sizes the finished item for every statement shape', { tags: ['update-item', 'data-plane'] }, () => {
  // Each statement carries `padding` bytes that land in the item. Whatever else
  // the statement holds, the padding that brings the stored item to exactly
  // 409,600 is accepted and one byte more is refused: nothing is added for a
  // second clause, a REMOVE, an ADD, a DELETE, a function, a document path or
  // the value's type, and a target that already holds a value is sized as one
  // that does not. Measured in eu-west-2 and us-west-2 on 2026-11-30 by
  // bisection, at a one-byte and at a 100-byte key.
  interface Grown {
    title: string
    seed: Record<string, AttributeValue>
    expression: string
    values: (padding: number) => Record<string, AttributeValue>
  }

  const z = { S: 'z' }
  const pad = (padding: number): AttributeValue => ({ S: asciiOfBytes(padding) })
  const padded = (extra: Record<string, AttributeValue> = {}) =>
    (padding: number) => ({ ':pad': pad(padding), ...extra })
  const fourElements = { L: [{ S: 'a' }, { S: 'b' }, { S: 'c' }, { S: 'd' }] }

  const shapes: Grown[] = [
    { title: 'two SET clauses', seed: {}, expression: 'SET b = :pad, e = :one', values: padded({ ':one': z }) },
    { title: 'a SET onto an attribute already present', seed: { b: z }, expression: 'SET b = :pad', values: padded() },
    { title: 'if_not_exists onto an absent attribute', seed: {}, expression: 'SET b = if_not_exists(b, :pad)', values: padded() },
    { title: 'a SET beside a REMOVE', seed: { w: { S: 'present' } }, expression: 'SET b = :pad REMOVE w', values: padded() },
    { title: 'a SET beside an ADD to a number', seed: { n: { N: '0' } }, expression: 'SET b = :pad ADD n :one', values: padded({ ':one': { N: '1' } }) },
    { title: 'a SET beside an ADD to a set', seed: { s: { SS: ['a'] } }, expression: 'SET b = :pad ADD s :more', values: padded({ ':more': { SS: ['bcdefghijk'] } }) },
    { title: 'a SET beside a DELETE from a set', seed: { s: { SS: ['a', 'bcdefghijk'] } }, expression: 'SET b = :pad DELETE s :gone', values: padded({ ':gone': { SS: ['bcdefghijk'] } }) },
    { title: 'a SET beside arithmetic', seed: { n: { N: '0' } }, expression: 'SET b = :pad, n = n + :one', values: padded({ ':one': { N: '1' } }) },
    { title: 'a SET beside if_not_exists', seed: { f: z }, expression: 'SET b = :pad, f = if_not_exists(f, :one)', values: padded({ ':one': z }) },
    { title: 'a SET beside list_append', seed: { l: { L: [z] } }, expression: 'SET b = :pad, l = list_append(l, :more)', values: padded({ ':more': { L: [z] } }) },
    { title: 'a SET beside a SET through a nested path', seed: { m: { M: { x: z } } }, expression: 'SET b = :pad, m.x = :one', values: padded({ ':one': z }) },
    { title: 'a SET of a binary value', seed: {}, expression: 'SET b = :pad', values: (padding) => ({ ':pad': { B: new Uint8Array(padding) } }) },
    { title: 'a SET of a list value', seed: {}, expression: 'SET b = :pad', values: (padding) => ({ ':pad': { L: [pad(padding)] } }) },
    { title: 'a SET of a map value', seed: {}, expression: 'SET b = :pad', values: (padding) => ({ ':pad': { M: { k: pad(padding) } } }) },
    { title: 'a SET of a string set value', seed: {}, expression: 'SET b = :pad', values: (padding) => ({ ':pad': { SS: [asciiOfBytes(padding)] } }) },
    { title: 'a SET beside BOOL and NULL values', seed: {}, expression: 'SET b = :pad, t = :true, u = :null', values: padded({ ':true': { BOOL: true }, ':null': { NULL: true } }) },
    { title: 'a SET through list index 3', seed: { l: fourElements }, expression: 'SET l[3] = :pad', values: padded() },
    { title: 'a SET through a list index past the end', seed: { l: { L: [z] } }, expression: 'SET l[3] = :pad', values: padded() },
    { title: 'a list_append of a padded element', seed: { l: { L: [z] } }, expression: 'SET l = list_append(l, :pad)', values: (padding) => ({ ':pad': { L: [pad(padding)] } }) },
  ]

  it.each(shapes)('caps $title at exactly 409,600', async (shape) => {
    const id = shapes.indexOf(shape)
    const accepted = key(`grown-${id}-a`)
    const refused = key(`grown-${id}-r`)
    const send = async (k: Record<string, AttributeValue>, padding: number) => {
      await ddb.send(new PutItemCommand({ TableName: TABLE, Item: { ...k, ...shape.seed } }))
      await updateItem(TABLE, k, shape.expression, shape.values(padding))
    }

    // One byte of padding shows what the rest of the finished item weighs.
    await send(accepted, 1)
    const padding = MAX_ITEM_BYTES - (documentItemBytes(await readItem(accepted)) - 1)

    await send(accepted, padding)
    expect(documentItemBytes(await readItem(accepted))).toBe(MAX_ITEM_BYTES)

    await expectDynamoError(() => send(refused, padding + 1), 'ValidationException', UPDATE_WORDING)
    expect(withSortedSets(await readItem(refused))).toEqual({ ...refused, ...shape.seed })
  })
})

// Every statement-limit case leaves the stored item small: the padded target
// already holds a value, and `if_not_exists` keeps it. So the finished item
// never binds and the limit found is the statement's alone. `limit` is the
// largest padding accepted; one byte more is refused. `after` is what the
// accepted statement leaves beside the key, where that is not the seed.
interface Shape {
  expression: string
  seed: Record<string, AttributeValue>
  values: (padding: number) => Record<string, AttributeValue>
  names?: Record<string, string>
  limit: number
  at?: (id: string) => Record<string, AttributeValue>
  after?: Record<string, AttributeValue>
  /** The route that sends the statement, UpdateItem unless named. */
  update?: (...args: Parameters<typeof updateItem>) => Promise<unknown>
}

let statementShapes = 0
async function statementLimitIs(shape: Shape): Promise<void> {
  statementShapes += 1
  const at = shape.at ?? ((id: string) => ({ pk: { S: id } }))
  const accepted = at(`W${statementShapes}`)
  const refused = at(`X${statementShapes}`)
  keysToClean.push(accepted, refused)
  const send = async (k: Record<string, AttributeValue>, padding: number) => {
    await ddb.send(new PutItemCommand({ TableName: TABLE, Item: { ...k, ...shape.seed } }))
    await (shape.update ?? updateItem)(TABLE, k, shape.expression, shape.values(padding), shape.names)
  }

  await send(accepted, shape.limit)
  expect(withSortedSets(await readItem(accepted))).toEqual({ ...accepted, ...(shape.after ?? shape.seed) })

  await expectDynamoError(() => send(refused, shape.limit + 1), 'ValidationException', UPDATE_WORDING)
}

// no negative-path: acceptance-mixed (asserts accepted and rejected cases)
describe('Item size limit by surface — UpdateItem sizes what its SET clauses write', { tags: ['update-item', 'data-plane'] }, () => {
  const x = { S: 'x' }
  const pad = (padding: number) => ({ S: asciiOfBytes(padding) })

  it('counts the target name with the value it is given', async () => {
    await statementLimitIs({
      expression: 'SET c = if_not_exists(c, :v)',
      seed: { c: x },
      values: (p) => ({ ':v': pad(p) }),
      limit: MAX_ITEM_BYTES - utf8Bytes('c'),
    })
    await statementLimitIs({
      expression: 'SET cccccccccc = if_not_exists(cccccccccc, :v)',
      seed: { cccccccccc: x },
      values: (p) => ({ ':v': pad(p) }),
      limit: MAX_ITEM_BYTES - utf8Bytes('cccccccccc'),
    })
  })

  it('counts the attribute an alias names, not the alias', async () => {
    await statementLimitIs({
      expression: 'SET #nnnnnnnnnn = if_not_exists(#nnnnnnnnnn, :v)',
      names: { '#nnnnnnnnnn': 'c' },
      seed: { c: x },
      values: (p) => ({ ':v': pad(p) }),
      limit: MAX_ITEM_BYTES - utf8Bytes('c'),
    })
  })

  it('does not count the key, an operand path or a placeholder name', async () => {
    await statementLimitIs({
      expression: 'SET c = if_not_exists(zzzzzzzzzz, :vvvvvvvvvv)',
      seed: { c: x, zzzzzzzzzz: x },
      values: (p) => ({ ':vvvvvvvvvv': pad(p) }),
      at: (id) => ({ pk: { S: id.padEnd(100, 'k') } }),
      limit: MAX_ITEM_BYTES - utf8Bytes('c'),
    })
  })

  it('counts a value at every use', async () => {
    await statementLimitIs({
      expression: 'SET c = if_not_exists(c, :v), d = if_not_exists(d, :v)',
      seed: { c: x, d: x },
      values: (p) => ({ ':v': pad(p) }),
      limit: MAX_ITEM_BYTES / 2 - utf8Bytes('c'),
    })
  })

  it('adds the clauses together', async () => {
    await statementLimitIs({
      expression: 'SET c = if_not_exists(c, :v), d = if_not_exists(d, :one)',
      seed: { c: x, d: x },
      values: (p) => ({ ':v': pad(p), ':one': { N: '1' } }),
      limit: MAX_ITEM_BYTES - utf8Bytes('c') - utf8Bytes('d') - attributeValueBytes({ N: '1' }),
    })
  })

  it('does not count a value used only in the condition', async () => {
    const k = key('cond-value')
    await ddb.send(new PutItemCommand({ TableName: TABLE, Item: { ...k, c: x } }))
    await ddb.send(new UpdateItemCommand({
      TableName: TABLE,
      Key: { ...k },
      UpdateExpression: 'SET b = :s',
      ConditionExpression: 'c <> :v',
      ExpressionAttributeValues: { ':s': x, ':v': pad(MAX_ITEM_BYTES + 100) },
    }))
    expect(await storedBytes(k)).toBe(itemBytes({ ...k, c: x, b: x }))
  })
})

// The padded clause in the three describes below is always
// `SET c = if_not_exists(c, :v)` on an item holding `c`, which costs the name
// `c` and the padding. What stands beside it, or in place of its target or its
// value, moves the limit by exactly what the statement's size counts for it.
// Measured in eu-west-2 and us-west-2 on 2026-11-30 by bisection.
const PADDED = 'SET c = if_not_exists(c, :v)'
const held = { S: 'x' }
const padOf = (padding: number): AttributeValue => ({ S: asciiOfBytes(padding) })
const thousand = { S: 'w'.repeat(1_000) }
const twentyByteNumber = { N: '12345678901234567890123456789012345678' }

// no negative-path: acceptance-mixed (asserts accepted and rejected cases)
describe('Item size limit by surface — UpdateItem sizes a SET target by the names in its path', { tags: ['update-item', 'data-plane'] }, () => {
  const nested = (top: string, leaf: string) => ({
    expression: `SET ${top}.${leaf} = if_not_exists(${top}.${leaf}, :v)`,
    seed: { [top]: { M: { [leaf]: held } } },
    values: (p: number) => ({ ':v': padOf(p) }),
    limit: MAX_ITEM_BYTES - utf8Bytes(top) - utf8Bytes(leaf),
  })

  it('counts every attribute name in a nested path', async () => {
    await statementLimitIs(nested('mmmmmmmmmm', 'x'))
    await statementLimitIs(nested('m', 'xxxxxxxxxx'))
  })

  it('counts each level of a deeper path', async () => {
    await statementLimitIs({
      expression: 'SET m.y.x = if_not_exists(m.y.x, :v)',
      seed: { m: { M: { y: { M: { x: held } } } } },
      values: (p) => ({ ':v': padOf(p) }),
      limit: MAX_ITEM_BYTES - 3,
    })
  })

  it('counts the attributes the aliases in a path name, not the aliases', async () => {
    await statementLimitIs({
      expression: 'SET #aaaaaaaaaa.#bbbbbbbbbb = if_not_exists(#aaaaaaaaaa.#bbbbbbbbbb, :v)',
      names: { '#aaaaaaaaaa': 'm', '#bbbbbbbbbb': 'x' },
      seed: { m: { M: { x: held } } },
      values: (p) => ({ ':v': padOf(p) }),
      limit: MAX_ITEM_BYTES - utf8Bytes('m') - utf8Bytes('x'),
    })
  })

  it('does not count a list index', async () => {
    await statementLimitIs({
      expression: 'SET l[3] = if_not_exists(l[3], :v)',
      seed: { l: { L: [held, held, held, held] } },
      values: (p) => ({ ':v': padOf(p) }),
      limit: MAX_ITEM_BYTES - utf8Bytes('l'),
    })
    await statementLimitIs({
      expression: 'SET m.l[0] = if_not_exists(m.l[0], :v)',
      seed: { m: { M: { l: { L: [held] } } } },
      values: (p) => ({ ':v': padOf(p) }),
      limit: MAX_ITEM_BYTES - utf8Bytes('m') - utf8Bytes('l'),
    })
  })

  // Both second clauses overwrite 1,000 bytes with 1,000 bytes, so the item
  // stays where it was and only the statement's size moves.
  it('counts a nested SET and an indexed SET as a second clause', async () => {
    await statementLimitIs({
      expression: `${PADDED}, m.x = :w`,
      seed: { c: held, m: { M: { x: padOf(1_000) } } },
      values: (p) => ({ ':v': padOf(p), ':w': thousand }),
      limit: MAX_ITEM_BYTES - utf8Bytes('c') - utf8Bytes('m') - utf8Bytes('x') - 1_000,
      after: { c: held, m: { M: { x: thousand } } },
    })
    await statementLimitIs({
      expression: `${PADDED}, l[3] = :w`,
      seed: { c: held, l: { L: [held, held, held, padOf(1_000)] } },
      values: (p) => ({ ':v': padOf(p), ':w': thousand }),
      limit: MAX_ITEM_BYTES - utf8Bytes('c') - utf8Bytes('l') - 1_000,
      after: { c: held, l: { L: [held, held, held, thousand] } },
    })
  })
})

// no negative-path: acceptance-mixed (asserts accepted and rejected cases)
describe('Item size limit by surface — UpdateItem sizes a SET value as it is given', { tags: ['update-item', 'data-plane'] }, () => {
  const valueOf = (build: (p: number) => AttributeValue) => ({
    expression: PADDED,
    seed: { c: held },
    values: (p: number) => ({ ':v': build(p) }),
    // The value's bytes over its padding, taken from an empty build.
    limit: MAX_ITEM_BYTES - utf8Bytes('c') - documentBytes(build(0)),
  })

  it('counts a list value and a map value with their own bytes', async () => {
    await statementLimitIs(valueOf((p) => ({ L: [padOf(p)] })))
    await statementLimitIs(valueOf((p) => ({ M: { k: padOf(p) } })))
  })

  it('counts a binary value and a string set value by their bytes', async () => {
    await statementLimitIs(valueOf((p) => ({ B: new Uint8Array(p) })))
    await statementLimitIs({
      expression: PADDED,
      seed: { c: held },
      values: (p) => ({ ':v': { SS: [asciiOfBytes(p)] } }),
      limit: MAX_ITEM_BYTES - utf8Bytes('c'),
    })
  })

  it('counts a BOOL value and a NULL value as one byte each', async () => {
    for (const flag of [{ BOOL: true }, { NULL: true }] as AttributeValue[]) {
      await statementLimitIs({
        expression: `${PADDED}, d = if_not_exists(d, :t)`,
        seed: { c: held, d: held },
        values: (p) => ({ ':v': padOf(p), ':t': flag }),
        limit: MAX_ITEM_BYTES - utf8Bytes('c') - utf8Bytes('d') - 1,
      })
    }
  })

  it('counts the number given to arithmetic, not the result', async () => {
    // 0 plus a 20-byte number, then a 20-byte number plus 0: the sum is the
    // same 20 bytes both times, and only the first statement is charged them.
    await statementLimitIs({
      expression: `${PADDED}, n = n + :n`,
      seed: { c: held, n: { N: '0' } },
      values: (p) => ({ ':v': padOf(p), ':n': twentyByteNumber }),
      limit: MAX_ITEM_BYTES - utf8Bytes('c') - utf8Bytes('n') - 20,
      after: { c: held, n: twentyByteNumber },
    })
    await statementLimitIs({
      expression: `${PADDED}, n = n + :n`,
      seed: { c: held, n: twentyByteNumber },
      values: (p) => ({ ':v': padOf(p), ':n': { N: '0' } }),
      limit: MAX_ITEM_BYTES - utf8Bytes('c') - utf8Bytes('n') - 1,
    })
  })

  it('counts the lists given to list_append, each with its own three bytes', async () => {
    const big = { L: [thousand] }
    const half = { L: [padOf(500)] }
    await statementLimitIs({
      expression: `${PADDED}, l = list_append(l, :big)`,
      seed: { c: held, l: { L: [held] } },
      values: (p) => ({ ':v': padOf(p), ':big': big }),
      limit: MAX_ITEM_BYTES - utf8Bytes('c') - utf8Bytes('l') - listBytes(1_000),
      after: { c: held, l: { L: [held, thousand] } },
    })
    await statementLimitIs({
      expression: `${PADDED}, l = list_append(:big, :half)`,
      seed: { c: held, l: { L: [held] } },
      values: (p) => ({ ':v': padOf(p), ':big': big, ':half': half }),
      limit: MAX_ITEM_BYTES - utf8Bytes('c') - utf8Bytes('l') - listBytes(1_000) - listBytes(500),
      after: { c: held, l: { L: [thousand, padOf(500)] } },
    })
  })

  it('does not count a value copied from another attribute', async () => {
    await statementLimitIs({
      expression: `${PADDED}, d = e`,
      seed: { c: held, d: padOf(1_000), e: thousand },
      values: (p) => ({ ':v': padOf(p) }),
      limit: MAX_ITEM_BYTES - utf8Bytes('c') - utf8Bytes('d'),
      after: { c: held, d: thousand, e: thousand },
    })
  })
})

// no negative-path: acceptance-mixed (asserts accepted and rejected cases)
describe('Item size limit by surface — UpdateItem sizes its ADD clauses, and not REMOVE or DELETE', { tags: ['update-item', 'data-plane'] }, () => {
  const e1000 = 'e'.repeat(1_000)

  it('counts the name and the number given to an ADD, not the result', async () => {
    await statementLimitIs({
      expression: `${PADDED} ADD n :n`,
      seed: { c: held, n: { N: '0' } },
      values: (p) => ({ ':v': padOf(p), ':n': twentyByteNumber }),
      limit: MAX_ITEM_BYTES - utf8Bytes('c') - utf8Bytes('n') - 20,
      after: { c: held, n: twentyByteNumber },
    })
    await statementLimitIs({
      expression: `${PADDED} ADD n :n`,
      seed: { c: held, n: twentyByteNumber },
      values: (p) => ({ ':v': padOf(p), ':n': { N: '0' } }),
      limit: MAX_ITEM_BYTES - utf8Bytes('c') - utf8Bytes('n') - 1,
    })
  })

  it('counts the elements given to an ADD on a set, not the set it leaves', async () => {
    // An element the set already holds is charged in full, and a new 10-byte
    // element is charged 10 bytes however large the set it joins.
    await statementLimitIs({
      expression: `${PADDED} ADD s :e`,
      seed: { c: held, s: { SS: [e1000] } },
      values: (p) => ({ ':v': padOf(p), ':e': { SS: [e1000] } }),
      limit: MAX_ITEM_BYTES - utf8Bytes('c') - utf8Bytes('s') - 1_000,
    })
    await statementLimitIs({
      expression: `${PADDED} ADD s :e`,
      seed: { c: held, s: { SS: [e1000] } },
      values: (p) => ({ ':v': padOf(p), ':e': { SS: ['bcdefghijk'] } }),
      limit: MAX_ITEM_BYTES - utf8Bytes('c') - utf8Bytes('s') - 10,
      after: { c: held, s: { SS: ['bcdefghijk', e1000] } },
    })
  })

  it('counts the attribute an ADD alias names, not the alias', async () => {
    await statementLimitIs({
      expression: `${PADDED} ADD #nnnnnnnnnn :n`,
      names: { '#nnnnnnnnnn': 'n' },
      seed: { c: held, n: { N: '0' } },
      values: (p) => ({ ':v': padOf(p), ':n': twentyByteNumber }),
      limit: MAX_ITEM_BYTES - utf8Bytes('c') - utf8Bytes('n') - 20,
      after: { c: held, n: twentyByteNumber },
    })
  })

  it('does not count a REMOVE clause', async () => {
    await statementLimitIs({
      expression: `${PADDED} REMOVE w`,
      seed: { c: held, w: thousand },
      values: (p) => ({ ':v': padOf(p) }),
      limit: MAX_ITEM_BYTES - utf8Bytes('c'),
      after: { c: held },
    })
    await statementLimitIs({
      expression: `${PADDED} REMOVE wwwwwwwwww`,
      seed: { c: held },
      values: (p) => ({ ':v': padOf(p) }),
      limit: MAX_ITEM_BYTES - utf8Bytes('c'),
    })
  })

  it('does not count a DELETE clause, whether or not it removes anything', async () => {
    await statementLimitIs({
      expression: `${PADDED} DELETE s :e`,
      seed: { c: held, s: { SS: ['a'] } },
      values: (p) => ({ ':v': padOf(p), ':e': { SS: [e1000] } }),
      limit: MAX_ITEM_BYTES - utf8Bytes('c'),
    })
    await statementLimitIs({
      expression: `${PADDED} DELETE s :e`,
      seed: { c: held, s: { SS: ['a', e1000] } },
      values: (p) => ({ ':v': padOf(p), ':e': { SS: [e1000] } }),
      limit: MAX_ITEM_BYTES - utf8Bytes('c'),
      after: { c: held, s: { SS: ['a'] } },
    })
  })
})

// no negative-path: acceptance-mixed (asserts accepted and rejected cases)
describe('Item size limit by surface — TransactWriteItems sizes an Update statement as UpdateItem does', { tags: ['transactions', 'data-plane'] }, () => {
  // An Update inside TransactWriteItems answers to the same statement limit as
  // UpdateItem, to the byte. The statement's size is known from the request
  // alone, so the refusal is a plain ValidationException raised before the
  // transaction opens, not the cancellation an Update over the finished-item
  // cap gets. Measured in eu-west-2 and us-west-2 on 2026-11-30.
  skipUnlessSupported(() => ddb.send(new TransactWriteItemsCommand({ TransactItems: [] })))

  const transactUpdate: Shape['update'] = (table, k, expression, values, names) =>
    ddb.send(new TransactWriteItemsCommand({
      TransactItems: [{
        Update: {
          TableName: table,
          Key: { ...k },
          UpdateExpression: expression,
          ExpressionAttributeValues: values,
          ExpressionAttributeNames: names,
        },
      }],
    }))

  it('counts the target name with the value it is given', async () => {
    for (const name of ['c', 'cccccccccc']) {
      await statementLimitIs({
        expression: `SET ${name} = if_not_exists(${name}, :v)`,
        seed: { [name]: held },
        values: (p) => ({ ':v': padOf(p) }),
        limit: MAX_ITEM_BYTES - utf8Bytes(name),
        update: transactUpdate,
      })
    }
  })

  // Two Updates each under the limit are accepted together although their
  // statements sum to more than 409,600: the limit is per action.
  it('applies the limit to each Update, not to the transaction', async () => {
    const first = key('txn-stmt-first')
    const second = key('txn-stmt-second')
    const half = MAX_ITEM_BYTES / 2 + 1_000
    for (const k of [first, second]) await ddb.send(new PutItemCommand({ TableName: TABLE, Item: { ...k, c: held } }))
    await ddb.send(new TransactWriteItemsCommand({
      TransactItems: [first, second].map((k) => ({
        Update: { TableName: TABLE, Key: { ...k }, UpdateExpression: PADDED, ExpressionAttributeValues: { ':v': padOf(half) } },
      })),
    }))
    for (const k of [first, second]) expect(await readItem(k)).toEqual({ ...k, c: held })
  })

  it('refuses the statement before the transaction runs, so a Put beside it is not written', async () => {
    const updated = key('txn-stmt-update')
    const beside = key('txn-stmt-beside')
    await ddb.send(new PutItemCommand({ TableName: TABLE, Item: { ...updated, c: held } }))
    await expectDynamoError(
      () => ddb.send(new TransactWriteItemsCommand({
        TransactItems: [
          { Put: { TableName: TABLE, Item: { ...beside, q: held } } },
          {
            Update: {
              TableName: TABLE,
              Key: { ...updated },
              UpdateExpression: PADDED,
              ExpressionAttributeValues: { ':v': padOf(MAX_ITEM_BYTES) },
            },
          },
        ],
      })),
      'ValidationException',
      UPDATE_WORDING,
    )
    const got = await ddb.send(new GetItemCommand({ TableName: TABLE, Key: { ...beside }, ConsistentRead: true }))
    expect(got.Item).toBeUndefined()
    expect(await readItem(updated)).toEqual({ ...updated, c: held })
  })
})

// no negative-path: acceptance-mixed (asserts accepted and rejected cases)
describe('Item size limit by surface — UpdateItem on an item already at the cap', { tags: ['update-item', 'data-plane'] }, () => {
  // Here the padding is in the stored item and the statement is small. A
  // statement that leaves a 409,600-byte item no larger is accepted whatever
  // its clauses, so no clause carries a charge of its own; one that grows the
  // item is accepted up to the byte. Measured in eu-west-2 and us-west-2 on
  // 2026-11-30.
  //
  // Every write to an item this size consumes 400 write units, and a new
  // on-demand table throttles a long enough burst of them. So this describe
  // sits apart from the other one that stores full items, with the
  // statement-size describes between them.
  interface Small {
    title: string
    seed: Record<string, AttributeValue>
    expression: string
    values?: Record<string, AttributeValue>
  }

  /** `k` and `seed` plus a padding attribute, `bytes` in all. */
  const itemOf = (k: Record<string, AttributeValue>, seed: Record<string, AttributeValue>, bytes: number) => {
    const item = { ...k, ...seed, p: { S: asciiOfBytes(bytes - documentItemBytes({ ...k, ...seed }) - utf8Bytes('p')) } }
    expect(documentItemBytes(item)).toBe(bytes)
    return item
  }
  const put = (item: Record<string, AttributeValue>) => ddb.send(new PutItemCommand({ TableName: TABLE, Item: item }))

  const unchanged: Small[] = [
    { title: 'a REMOVE of an absent attribute', seed: {}, expression: 'REMOVE ww' },
    { title: 'an ADD of zero', seed: { n: { N: '0' } }, expression: 'ADD n :zero', values: { ':zero': { N: '0' } } },
    { title: 'a DELETE of an absent element', seed: { s: { SS: ['a'] } }, expression: 'DELETE s :absent', values: { ':absent': { SS: ['q'] } } },
    { title: 'arithmetic adding zero', seed: { n: { N: '0' } }, expression: 'SET n = n + :zero', values: { ':zero': { N: '0' } } },
    { title: 'if_not_exists over a present attribute', seed: { c: { S: 'x' } }, expression: 'SET c = if_not_exists(c, :other)', values: { ':other': { S: 'yyyyy' } } },
  ]

  it.each(unchanged)('accepts $title on a 409,600-byte item', async (shape) => {
    const k = key(`full-${unchanged.indexOf(shape)}`)
    const item = itemOf(k, shape.seed, MAX_ITEM_BYTES)
    await put(item)
    await updateItem(TABLE, k, shape.expression, shape.values)
    expect(await readItem(k)).toEqual(item)
  })

  // `grows` is what the statement adds to the item: a new number attribute is
  // its name and the number, a set gains its new element, and 0 becoming 1
  // gains a byte.
  const growing: (Small & { grows: number })[] = [
    { title: 'an ADD of 1 to an absent number', seed: {}, expression: 'ADD n :one', values: { ':one': { N: '1' } }, grows: 3 },
    { title: 'an ADD of a 10-byte element to a set', seed: { s: { SS: ['a'] } }, expression: 'ADD s :more', values: { ':more': { SS: ['bcdefghijk'] } }, grows: 10 },
    { title: 'arithmetic taking 0 to 1', seed: { n: { N: '0' } }, expression: 'SET n = n + :one', values: { ':one': { N: '1' } }, grows: 1 },
  ]

  it.each(growing)('accepts $title up to a finished item of 409,600', async (shape) => {
    const id = growing.indexOf(shape)
    const accepted = key(`grow-${id}-a`)
    const refused = key(`grow-${id}-r`)

    await put(itemOf(accepted, shape.seed, MAX_ITEM_BYTES - shape.grows))
    await updateItem(TABLE, accepted, shape.expression, shape.values)
    expect(documentItemBytes(await readItem(accepted))).toBe(MAX_ITEM_BYTES)

    const oneMore = itemOf(refused, shape.seed, MAX_ITEM_BYTES - shape.grows + 1)
    await put(oneMore)
    await expectDynamoError(
      () => updateItem(TABLE, refused, shape.expression, shape.values),
      'ValidationException',
      UPDATE_WORDING,
    )
    expect(await readItem(refused)).toEqual(oneMore)
  })
})

// no negative-path: acceptance-mixed (asserts accepted and rejected cases)
describe('Item size limit by surface — AttributeUpdates sizes the finished item', { tags: ['update-item', 'legacy', 'data-plane'] }, () => {
  // The legacy parameter caps the finished item at exactly 409,600, key and
  // untouched attributes included. Captured in eu-west-2 on 2026-10-09 with and
  // without an untouched attribute.
  //
  // It also answers to the statement limit UpdateItem applies to an update
  // expression, to the byte: a PUT or an ADD costs the attribute's name and the
  // value it is given. Almost every legacy request stores everything it is
  // given, so the finished item binds first and the two limits look the same.
  // An ADD whose number cancels the one stored is the exception: it is given 20
  // bytes and leaves a 1-byte zero. Measured in eu-west-2 and us-west-2 on
  // 2026-11-30 and 2026-12-01 against `SET b = :pad ADD n :x`, which gave the
  // same edge.
  for (const [label, untouched] of [['alone', {}], ['beside an untouched attribute', { u: { S: 'y'.repeat(10) } }]] as const) {
    it(`caps the finished item at exactly 409,600 ${label}`, async () => {
      const accepted = key(`au-${label.length}-at`)
      const refused = key(`au-${label.length}-over`)
      const padding = (k: Record<string, AttributeValue>) =>
        MAX_ITEM_BYTES - itemBytes(k) - utf8Bytes('b') - itemBytes(untouched)
      const send = async (k: Record<string, AttributeValue>, bytes: number) => {
        if (Object.keys(untouched).length > 0) {
          await ddb.send(new PutItemCommand({ TableName: TABLE, Item: { ...k, ...untouched } }))
        }
        await ddb.send(new UpdateItemCommand({
          TableName: TABLE,
          Key: { ...k },
          AttributeUpdates: { b: { Action: 'PUT', Value: { S: asciiOfBytes(bytes) } } },
        }))
      }
      await send(accepted, padding(accepted))
      const stored = await ddb.send(new GetItemCommand({ TableName: TABLE, Key: { ...accepted }, ConsistentRead: true }))
      expect(itemBytes(stored.Item as Record<string, AttributeValue>)).toBe(MAX_ITEM_BYTES)
      await expectDynamoError(() => send(refused, padding(refused) + 1), 'ValidationException', UPDATE_WORDING)
    })
  }

  it('sizes a PUT and an ADD by the names and values given, as UpdateItem sizes an expression', async () => {
    const accepted = { pk: { S: 'N' } }
    const refused = { pk: { S: 'O' } }
    keysToClean.push(accepted, refused)
    const negative = { N: `-${twentyByteNumber.N}` }
    const send = async (k: Record<string, AttributeValue>, padding: number) => {
      await ddb.send(new PutItemCommand({ TableName: TABLE, Item: { ...k, n: negative } }))
      await ddb.send(new UpdateItemCommand({
        TableName: TABLE,
        Key: { ...k },
        AttributeUpdates: {
          b: { Action: 'PUT', Value: padOf(padding) },
          n: { Action: 'ADD', Value: twentyByteNumber },
        },
      }))
    }
    // Each action costs its name and its value: `b` and the padding, `n` and 20.
    const limit = MAX_ITEM_BYTES - utf8Bytes('b') - utf8Bytes('n') - 20

    await send(accepted, limit)
    expect(await readItem(accepted)).toEqual({ ...accepted, b: padOf(limit), n: { N: '0' } })

    // One byte more is refused, though the item it would leave is well under
    // the cap.
    const finished = itemBytes({ ...refused, b: padOf(limit + 1), n: { N: '0' } })
    expect(finished).toBeLessThan(MAX_ITEM_BYTES)
    await expectDynamoError(() => send(refused, limit + 1), 'ValidationException', UPDATE_WORDING)
    expect(await readItem(refused)).toEqual({ ...refused, n: negative })
  })
})

// no negative-path: acceptance-mixed (asserts accepted and rejected cases)
describe('Item size limit by surface — UpdateItem checks the charge before the condition', { tags: ['update-item', 'data-plane'] }, () => {
  // `SET c = if_not_exists(c, :huge)` on an item that already holds `c` leaves
  // the item tiny, but the statement carries 409,700 bytes. The statement's size
  // is refused before the ConditionExpression is evaluated: a failing condition
  // still gets the size refusal, not ConditionalCheckFailedException, and a
  // passing one is refused too. Captured in eu-west-2 on 2026-10-09, and still
  // the answer on 2026-11-21.
  const huge = { S: 'h'.repeat(409_700) }
  const send = async (k: Record<string, AttributeValue>, condition?: string) => {
    await ddb.send(new PutItemCommand({ TableName: TABLE, Item: { ...k, c: { S: 'x' } } }))
    await ddb.send(new UpdateItemCommand({
      TableName: TABLE,
      Key: { ...k },
      UpdateExpression: 'SET c = if_not_exists(c, :huge)',
      ConditionExpression: condition,
      ExpressionAttributeValues: { ':huge': huge },
    }))
  }

  it('refuses an over-limit charge even when the condition would fail', async () => {
    await expectDynamoError(() => send(key('order-fails'), 'attribute_exists(nope)'), 'ValidationException', UPDATE_WORDING)
  })

  it('refuses an over-limit charge when the condition passes, and with no condition', async () => {
    await expectDynamoError(() => send(key('order-passes'), 'attribute_exists(c)'), 'ValidationException', UPDATE_WORDING)
    await expectDynamoError(() => send(key('order-none')), 'ValidationException', UPDATE_WORDING)
  })
})

// ── PartiQL UPDATE ────────────────────────────────────────────────────────────
//
// The three PartiQL routes each probe their own command, since a target can
// implement one without the others. Each sends a statement and its parameters
// and reports the outcome as it is, so a refusal is asserted in that route's
// own form: ExecuteStatement throws ValidationException, BatchExecuteStatement
// answers 200 with a ValidationError on the statement's response, and
// ExecuteTransaction cancels with a ValidationError reason.
interface PartiqlRoute {
  name: string
  /** Where a request-validation message says the statement sits. */
  statementPath: string
  send: (statement: string, parameters?: AttributeValue[]) => Promise<unknown>
  /** Statement accepted: for BatchExecuteStatement that means no Error on its response. */
  accepts: (statement: string, parameters?: AttributeValue[]) => Promise<void>
  refusesForSize: (statement: string, parameters?: AttributeValue[]) => Promise<void>
}

// no negative-path: acceptance-mixed (asserts accepted and rejected cases)
describe('Item size limit by surface — PartiQL UPDATE sizes the finished item, not the statement', { tags: ['partiql', 'data-plane'] }, () => {
  // `SET c = if_not_exists(c, ?)` on an item holding `c`, with the default
  // passed as a parameter, is accepted on all three routes however large the
  // unused default: 409,600 bytes for a one-byte name, which UpdateItem and a
  // transacted Update refuse, and also 409,700 and 1,000,000 bytes when
  // measured. No larger figure was tried. The item is left as it was. Only the
  // finished item is capped, at the same 409,600: the same statement on an
  // item without `c` lands the default and is refused one byte past it.
  // Measured in eu-west-2 and us-west-2 on 2026-11-30.
  const partiqlRoutes: PartiqlRoute[] = [
    {
      name: 'ExecuteStatement',
      statementPath: 'statement',
      send: (Statement, Parameters) => ddb.send(new ExecuteStatementCommand({ Statement, Parameters })),
      accepts: async (Statement, Parameters) => {
        await ddb.send(new ExecuteStatementCommand({ Statement, Parameters }))
      },
      refusesForSize: (Statement, Parameters) => expectDynamoError(
        () => ddb.send(new ExecuteStatementCommand({ Statement, Parameters })),
        'ValidationException',
        UPDATE_WORDING,
      ),
    },
    {
      name: 'BatchExecuteStatement',
      statementPath: 'statements.1.member.statement',
      send: (Statement, Parameters) => ddb.send(new BatchExecuteStatementCommand({ Statements: [{ Statement, Parameters }] })),
      accepts: async (Statement, Parameters) => {
        const res = await ddb.send(new BatchExecuteStatementCommand({ Statements: [{ Statement, Parameters }] }))
        expect(res.Responses?.[0]?.Error).toBeUndefined()
      },
      refusesForSize: async (Statement, Parameters) => {
        const res = await ddb.send(new BatchExecuteStatementCommand({ Statements: [{ Statement, Parameters }] }))
        expect(res.Responses?.[0]?.Error?.Code).toBe('ValidationError')
        expect(res.Responses?.[0]?.Error?.Message).toContain(UPDATE_WORDING)
      },
    },
    {
      name: 'ExecuteTransaction',
      statementPath: 'transactStatements.1.member.statement',
      send: (Statement, Parameters) => ddb.send(new ExecuteTransactionCommand({ TransactStatements: [{ Statement, Parameters }] })),
      accepts: async (Statement, Parameters) => {
        await ddb.send(new ExecuteTransactionCommand({ TransactStatements: [{ Statement, Parameters }] }))
      },
      refusesForSize: async (Statement, Parameters) => {
        let thrown: unknown
        try {
          await ddb.send(new ExecuteTransactionCommand({ TransactStatements: [{ Statement, Parameters }] }))
        } catch (e: unknown) {
          thrown = e
        }
        expect(thrown).toBeInstanceOf(TransactionCanceledException)
        const cancelled = thrown as TransactionCanceledException
        expect(cancelled.CancellationReasons?.[0]?.Code).toBe('ValidationError')
        expect(cancelled.CancellationReasons?.[0]?.Message).toContain(UPDATE_WORDING)
      },
    },
  ]

  /** Probe each route with a read, and skip the tests of any route the target does not implement. */
  function partiqlSupport(): Record<string, boolean> {
    const supported: Record<string, boolean> = {}
    beforeAll(async () => {
      for (const route of partiqlRoutes) {
        supported[route.name] = true
        try {
          await route.send(`SELECT * FROM "${TABLE}" WHERE pk = 'size-canary'`)
        } catch (e: unknown) {
          if (isUnsupportedFault(e) || (e instanceof Error && e.name === 'UnrecognizedClientException')) {
            supported[route.name] = false
          }
        }
      }
    })
    return supported
  }

  const supported = partiqlSupport()
  const statement = `UPDATE "${TABLE}" SET c = if_not_exists(c, ?) WHERE pk = ?`

  for (const route of partiqlRoutes) {
    it(`${route.name} accepts an unused default of 409,600 bytes, which UpdateItem refuses`, async ({ skip }) => {
      if (!supported[route.name]) return skip()
      const k = key(`pql-stmt-${route.name}`)
      await ddb.send(new PutItemCommand({ TableName: TABLE, Item: { ...k, c: held } }))
      await route.accepts(statement, [padOf(MAX_ITEM_BYTES), k.pk])
      expect(await readItem(k)).toEqual({ ...k, c: held })
    })
  }

  for (const route of partiqlRoutes) {
    it(`${route.name} caps the default it lands at a finished item of 409,600`, async ({ skip }) => {
      if (!supported[route.name]) return skip()
      const accepted = key(`pql-fin-${route.name}-at`)
      const refused = key(`pql-fin-${route.name}-over`)
      const padding = (k: Record<string, AttributeValue>) => MAX_ITEM_BYTES - itemBytes(k) - utf8Bytes('c')
      for (const k of [accepted, refused]) await ddb.send(new PutItemCommand({ TableName: TABLE, Item: { ...k } }))

      await route.accepts(statement, [padOf(padding(accepted)), accepted.pk])
      expect(await storedBytes(accepted)).toBe(MAX_ITEM_BYTES)

      await route.refusesForSize(statement, [padOf(padding(refused) + 1), refused.pk])
      expect(await readItem(refused)).toEqual({ ...refused })
    })
  }

  // Written into the statement as a literal, the default never reaches either
  // size limit. The statement text is capped at 8,192 characters, so a literal
  // of 409,599 bytes is refused for its length alone, with a top-level
  // ValidationException on all three routes that echoes the whole statement
  // and names the route's own path to it. Pinned at 8,192 and 8,193 rather
  // than with a 400KB literal, since the answer is the same and the request
  // far smaller. The literal carries 100 two-byte characters, so the accepted
  // statement is 8,292 bytes: the cap counts characters, not bytes.
  for (const route of partiqlRoutes) {
    it(`${route.name} accepts a statement with its default inline up to 8,192 characters`, async ({ skip }) => {
      if (!supported[route.name]) return skip()
      const k = key(`pql-text-${route.name}`)
      await ddb.send(new PutItemCommand({ TableName: TABLE, Item: { ...k, c: held } }))
      const inline = (length: number) => {
        const shell = (fill: string) => `UPDATE "${TABLE}" SET c = if_not_exists(c, '${fill}') WHERE pk = '${k.pk.S}'`
        const text = shell('é'.repeat(100) + 'v'.repeat(length - shell('').length - 100))
        expect(text).toHaveLength(length)
        expect(utf8Bytes(text)).toBe(length + 100)
        return text
      }

      await route.accepts(inline(8_192))
      expect(await readItem(k)).toEqual({ ...k, c: held })

      await expectDynamoError(
        () => route.send(inline(8_193)),
        'ValidationException',
        new RegExp(`^1 validation error detected: Value '.*' at '${route.statementPath.replace(/\./g, '\\.')}' failed to satisfy constraint: Member must have length less than or equal to 8192$`, 's'),
      )
    })
  }
})
