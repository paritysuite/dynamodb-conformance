import {
  PutItemCommand,
  GetItemCommand,
  UpdateItemCommand,
  type AttributeValue,
  type UpdateItemCommandInput,
  type UpdateItemCommandOutput,
} from '@aws-sdk/client-dynamodb'
import { ddb } from '../../../src/client.js'
import { declareTables, hashTableDef, cleanupItems, expectDynamoError } from '../../../src/helpers.js'

declareTables(hashTableDef)

// The document paths an UpdateExpression may not use. Two are decided from the
// expression alone, before the item is read: paths that overlap, and a list
// index the grammar does not allow. The third needs the item: a path that
// runs through something which is not a map or a list at that step.
// Captured in eu-west-2 and us-west-2, 2026-11-29.

type Attrs = Record<string, AttributeValue>
type UpdateExtra = Omit<UpdateItemCommandInput, 'TableName' | 'Key' | 'UpdateExpression'>

const S = (s: string): AttributeValue => ({ S: s })
const N = (n: number): AttributeValue => ({ N: String(n) })
const strings = (...xs: string[]): AttributeValue => ({ L: xs.map(S) })

const keys: { pk: { S: string } }[] = []

/** Write the item a test starts from, replacing whatever an earlier attempt left. */
async function seed(pk: string, attrs: Attrs): Promise<void> {
  keys.push({ pk: { S: pk } })
  await ddb.send(new PutItemCommand({ TableName: hashTableDef.name, Item: { pk: { S: pk }, ...attrs } }))
}

function update(pk: string, UpdateExpression: string, extra: UpdateExtra = {}): Promise<UpdateItemCommandOutput> {
  return ddb.send(
    new UpdateItemCommand({ TableName: hashTableDef.name, Key: { pk: { S: pk } }, UpdateExpression, ...extra }),
  )
}

/** The stored item without its key, read consistently. */
async function stored(pk: string): Promise<Attrs | undefined> {
  const res = await ddb.send(
    new GetItemCommand({ TableName: hashTableDef.name, Key: { pk: { S: pk } }, ConsistentRead: true }),
  )
  if (!res.Item) return undefined
  const { pk: _key, ...rest } = res.Item
  return rest
}

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** The whole message, nothing before or after. */
const exactly = (text: string): RegExp => new RegExp(`^${escapeRegExp(text)}$`)

/**
 * A message ending in `text`. Expression errors arrive inside a
 * "1 validation error detected: " envelope that not every region adds, so the
 * start floats and the rest is pinned to the last character.
 */
const ending = (text: string): RegExp => new RegExp(`${escapeRegExp(text)}$`)

const overlap = (one: string, two: string): RegExp =>
  ending(
    'Invalid UpdateExpression: Two document paths overlap with each other; ' +
      `must remove or rewrite one of these paths; path one: ${one}, path two: ${two}`,
  )

const INVALID_PATH = exactly('The document path provided in the update expression is invalid for update')
const WRONG_TYPE = exactly('An operand in the update expression has an incorrect data type')

const X = { ExpressionAttributeValues: { ':v': S('X') } }

describe('UpdateItem — overlapping document paths', { tags: ['update-item', 'data-plane', 'negative-path'] }, () => {
  afterAll(() => cleanupItems(hashTableDef.name, keys))

  // ported from aws-emulator-evaluation-suite: dynamodb/deep-dynamodb-2-same-list-index-in-two-clauses-rejected
  it('rejects one list index named in two clauses', async () => {
    const pk = 'pv-overlap-index'
    const before = { l: strings('a', 'b', 'c', 'd', 'e') }
    await seed(pk, before)

    // The index is rendered as a path element of its own: [l, [1]].
    await expectDynamoError(() => update(pk, 'REMOVE l[1] SET l[1] = :v', X), 'ValidationException', overlap('[l, [1]]', '[l, [1]]'))
    await expectDynamoError(() => update(pk, 'REMOVE l[1], l[1]'), 'ValidationException', overlap('[l, [1]]', '[l, [1]]'))
    await expectDynamoError(
      () => update(pk, 'SET l[0] = :v, l[0] = :w', { ExpressionAttributeValues: { ':v': S('X'), ':w': S('Y') } }),
      'ValidationException',
      overlap('[l, [0]]', '[l, [0]]'),
    )

    expect(await stored(pk)).toEqual(before)
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/deep-dynamodb-2-overlapping-document-paths-rejected
  it('rejects a path beside its own parent', async () => {
    const pk = 'pv-overlap-parent'
    const before = { a: { M: { b: N(1) } } }
    await seed(pk, before)

    await expectDynamoError(
      () => update(pk, 'SET a.b = :v REMOVE a', { ExpressionAttributeValues: { ':v': N(2) } }),
      'ValidationException',
      overlap('[a, b]', '[a]'),
    )
    await expectDynamoError(
      () => update(pk, 'SET a.b = :v, a.b.c = :w', { ExpressionAttributeValues: { ':v': N(2), ':w': N(3) } }),
      'ValidationException',
      overlap('[a, b]', '[a, b, c]'),
    )

    expect(await stored(pk)).toEqual(before)
  })

  it('names the two paths in the order the expression wrote them, by attribute name', async () => {
    const pk = 'pv-overlap-order'
    const before = { a: { M: { b: N(1) } }, val: S('original') }
    await seed(pk, before)
    const two = { ExpressionAttributeValues: { ':v': N(2), ':w': N(3) } }

    await expectDynamoError(
      () => update(pk, 'REMOVE a SET a.b = :v', { ExpressionAttributeValues: { ':v': N(2) } }),
      'ValidationException',
      overlap('[a]', '[a, b]'),
    )
    await expectDynamoError(() => update(pk, 'SET a.b.c = :w, a.b = :v', two), 'ValidationException', overlap('[a, b, c]', '[a, b]'))
    await expectDynamoError(() => update(pk, 'SET a = :v, a.b = :w', two), 'ValidationException', overlap('[a]', '[a, b]'))

    // A placeholder is reported as the attribute it stands for.
    await expectDynamoError(
      () =>
        update(pk, 'SET #a.#b = :v REMOVE #a', {
          ExpressionAttributeNames: { '#a': 'a', '#b': 'b' },
          ExpressionAttributeValues: { ':v': N(2) },
        }),
      'ValidationException',
      overlap('[a, b]', '[a]'),
    )
    await expectDynamoError(
      () =>
        update(pk, 'SET #v = :a, #v = :b', {
          ExpressionAttributeNames: { '#v': 'val' },
          ExpressionAttributeValues: { ':a': S('first'), ':b': S('second') },
        }),
      'ValidationException',
      overlap('[val]', '[val]'),
    )

    expect(await stored(pk)).toEqual(before)
  })

  it('rejects a list beside one of its elements, and an element beside its child', async () => {
    const pk = 'pv-overlap-list'
    const before = { l: { L: [{ M: { x: S('1') } }, S('b')] } }
    await seed(pk, before)

    await expectDynamoError(() => update(pk, 'SET l[0] = :v REMOVE l', X), 'ValidationException', overlap('[l, [0]]', '[l]'))
    await expectDynamoError(
      () => update(pk, 'SET l[0].x = :v, l[0] = :w', { ExpressionAttributeValues: { ':v': S('X'), ':w': S('Y') } }),
      'ValidationException',
      overlap('[l, [0], x]', '[l, [0]]'),
    )

    expect(await stored(pk)).toEqual(before)
  })

  it('rejects one path named by two different actions', async () => {
    const pk = 'pv-overlap-actions'
    const before = { n: N(1), m: { M: { s: { SS: ['a'] } } } }
    await seed(pk, before)

    await expectDynamoError(
      () => update(pk, 'SET n = :v ADD n :w', { ExpressionAttributeValues: { ':v': N(2), ':w': N(3) } }),
      'ValidationException',
      overlap('[n]', '[n]'),
    )
    await expectDynamoError(
      () =>
        update(pk, 'ADD m.s :v DELETE m.s :w', {
          ExpressionAttributeValues: { ':v': { SS: ['b'] }, ':w': { SS: ['a'] } },
        }),
      'ValidationException',
      overlap('[m, s]', '[m, s]'),
    )

    expect(await stored(pk)).toEqual(before)
  })

  it('rejects the overlap before reading the item, so a missing item is not created', async () => {
    const pk = 'pv-overlap-missing-item'
    keys.push({ pk: { S: pk } })

    await expectDynamoError(
      () => update(pk, 'SET val = :a, val = :b', { ExpressionAttributeValues: { ':a': S('1'), ':b': S('2') } }),
      'ValidationException',
      overlap('[val]', '[val]'),
    )
    // SET a.b on a missing item is an invalid path in its own right. The
    // overlap is what gets reported, because it is found first.
    await expectDynamoError(
      () => update(pk, 'SET a.b = :v REMOVE a', { ExpressionAttributeValues: { ':v': N(2) } }),
      'ValidationException',
      overlap('[a, b]', '[a]'),
    )

    expect(await stored(pk)).toBeUndefined()
  })
})

describe('UpdateItem — document paths that do not overlap', { tags: ['update-item', 'data-plane'] }, () => {
  afterAll(() => cleanupItems(hashTableDef.name, keys))

  it('accepts sibling list indexes, and a dotted attribute name beside the nested path it resembles', async () => {
    const pk = 'pv-no-overlap'
    await seed(pk, { l: strings('a', 'b', 'c', 'd', 'e'), a: { M: { b: N(1) } }, 'a.b': S('top-level') })

    await update(pk, 'SET l[0] = :v, l[1] = :w REMOVE l[4]', {
      ExpressionAttributeValues: { ':v': S('X'), ':w': S('Y') },
    })
    // #ab is one top-level attribute whose name contains a dot; a.b is the
    // child b of the map a. They are different paths and both are written.
    await update(pk, 'SET #ab = :v, a.b = :w', {
      ExpressionAttributeNames: { '#ab': 'a.b' },
      ExpressionAttributeValues: { ':v': N(2), ':w': N(3) },
    })

    expect(await stored(pk)).toEqual({ l: strings('X', 'Y', 'c', 'd'), a: { M: { b: N(3) } }, 'a.b': N(2) })
  })
})

describe('UpdateItem — paths through a non-container', { tags: ['update-item', 'data-plane', 'negative-path'] }, () => {
  afterAll(() => cleanupItems(hashTableDef.name, keys))

  const doc = (): Attrs => ({
    word: S('scalar'),
    num: N(1),
    tags: strings('a', 'b'),
    mp: { M: { k: S('v') } },
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/deep-dynamodb-2-list-index-on-non-list-rejected
  it('rejects SET with a list index on an attribute that is not a list, or is absent', async () => {
    const pk = 'pv-set-index-non-list'
    await seed(pk, doc())

    for (const path of ['word[0]', 'num[0]', 'mp[0]', 'nope[0]']) {
      await expectDynamoError(() => update(pk, `SET ${path} = :v`, X), 'ValidationException', INVALID_PATH)
    }

    // Nothing changed, and the absent attribute was not created.
    expect(await stored(pk)).toEqual(doc())
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/update-set-through-scalar-parent-and-scalar-list-element-child-rejected
  it('rejects SET through a scalar attribute, a scalar list element or a list addressed by key', async () => {
    const pk = 'pv-set-through-scalar'
    await seed(pk, doc())

    // word is a String and tags[0] is a String; tags is a list, which has no keys.
    for (const path of ['word.child', 'tags[0].child', 'tags[0][0]', 'tags.child']) {
      await expectDynamoError(() => update(pk, `SET ${path} = :v`, X), 'ValidationException', INVALID_PATH)
    }

    expect(await stored(pk)).toEqual(doc())
  })

  it('rejects SET through a missing map key or a list element past the end', async () => {
    const pk = 'pv-set-through-missing'
    await seed(pk, doc())

    // SET creates the last segment of a path and nothing above it: mp.nope
    // would have to exist already, and so would tags[9].
    for (const path of ['mp.nope.deep', 'mp.nope[0]', 'tags[9].child', 'tags[9][0]']) {
      await expectDynamoError(() => update(pk, `SET ${path} = :v`, X), 'ValidationException', INVALID_PATH)
    }

    expect(await stored(pk)).toEqual(doc())
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/update-remove-add-delete-through-invalid-path-rejected
  it('rejects REMOVE, ADD and DELETE through a scalar attribute', async () => {
    const pk = 'pv-actions-through-scalar'
    await seed(pk, doc())

    await expectDynamoError(() => update(pk, 'REMOVE word.child'), 'ValidationException', INVALID_PATH)
    await expectDynamoError(
      () => update(pk, 'ADD word.hits :one', { ExpressionAttributeValues: { ':one': N(1) } }),
      'ValidationException',
      INVALID_PATH,
    )
    await expectDynamoError(
      () => update(pk, 'DELETE word.tags :v', { ExpressionAttributeValues: { ':v': { SS: ['x'] } } }),
      'ValidationException',
      INVALID_PATH,
    )

    expect(await stored(pk)).toEqual(doc())
  })

  it('rejects REMOVE through the wrong kind of container or a missing parent', async () => {
    const pk = 'pv-remove-through'
    await seed(pk, doc())

    // REMOVE of a missing last segment is a no-op (REMOVE mp.nope, REMOVE
    // tags[9]). Every path here fails one step earlier than that.
    for (const path of [
      'word[0]',
      'mp[0]',
      'tags.child',
      'tags[0].child',
      'tags[0][0]',
      'tags[9].child',
      'mp.nope.deep',
      'nope.child',
      'nope[0]',
    ]) {
      await expectDynamoError(() => update(pk, `REMOVE ${path}`), 'ValidationException', INVALID_PATH)
    }

    expect(await stored(pk)).toEqual(doc())
  })

  it('rejects ADD and DELETE through the wrong kind of container or an absent attribute', async () => {
    const pk = 'pv-add-delete-through'
    await seed(pk, doc())
    const one = { ExpressionAttributeValues: { ':v': N(1) } }
    const set = { ExpressionAttributeValues: { ':v': { SS: ['x'] } } }

    for (const path of ['word[0]', 'mp[0]', 'tags.k', 'tags[0].k', 'nope.c']) {
      await expectDynamoError(() => update(pk, `ADD ${path} :v`, one), 'ValidationException', INVALID_PATH)
    }
    for (const path of ['word[0]', 'nope.c', 'nope[0]']) {
      await expectDynamoError(() => update(pk, `DELETE ${path} :v`, set), 'ValidationException', INVALID_PATH)
    }

    expect(await stored(pk)).toEqual(doc())
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/update-item-add-list-index-type-mismatch-and-missing-attribute-rejected
  it('rejects ADD on a list element of the wrong type, and through an index on an absent attribute', async () => {
    const pk = 'pv-add-index-type'
    const before = { a: { L: [N(1), S('x')] } }
    await seed(pk, before)

    // A set onto a Number element, then a Number onto a String element.
    await expectDynamoError(
      () => update(pk, 'ADD a[0] :v', { ExpressionAttributeValues: { ':v': { SS: ['x'] } } }),
      'ValidationException',
      WRONG_TYPE,
    )
    await expectDynamoError(
      () => update(pk, 'ADD a[1] :v', { ExpressionAttributeValues: { ':v': N(5) } }),
      'ValidationException',
      WRONG_TYPE,
    )
    // With no attribute b at all, it is the path that is wrong, not the type.
    await expectDynamoError(
      () => update(pk, 'ADD b[5] :v', { ExpressionAttributeValues: { ':v': N(1) } }),
      'ValidationException',
      INVALID_PATH,
    )

    expect(await stored(pk)).toEqual(before)
  })

  it('rejects ADD and DELETE on a nested value of the wrong type', async () => {
    const pk = 'pv-nested-type'
    const before = { m: { M: { s: S('x'), ns: { NS: ['1'] } } }, l: strings('a') }
    await seed(pk, before)
    const set = { ExpressionAttributeValues: { ':v': { SS: ['a'] } } }

    await expectDynamoError(
      () => update(pk, 'ADD m.s :v', { ExpressionAttributeValues: { ':v': N(5) } }),
      'ValidationException',
      WRONG_TYPE,
    )
    // DELETE needs a set of the operand's own kind at the path: a String is
    // refused, and so is a number set.
    await expectDynamoError(() => update(pk, 'DELETE m.s :v', set), 'ValidationException', WRONG_TYPE)
    await expectDynamoError(() => update(pk, 'DELETE m.ns :v', set), 'ValidationException', WRONG_TYPE)
    await expectDynamoError(() => update(pk, 'DELETE l[0] :v', set), 'ValidationException', WRONG_TYPE)

    expect(await stored(pk)).toEqual(before)
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/update-item-set-list-index-on-missing-item-rejected
  it('rejects SET and ADD through a nested path on a missing item, and creates nothing', async () => {
    const pk = 'pv-missing-item-rejected'
    keys.push({ pk: { S: pk } })

    for (const path of ['b[1]', 'a.b']) {
      await expectDynamoError(() => update(pk, `SET ${path} = :v`, X), 'ValidationException', INVALID_PATH)
      await expectDynamoError(
        () => update(pk, `ADD ${path} :v`, { ExpressionAttributeValues: { ':v': N(1) } }),
        'ValidationException',
        INVALID_PATH,
      )
    }

    expect(await stored(pk)).toBeUndefined()
  })
})

describe('UpdateItem — nested paths on a missing item', { tags: ['update-item', 'data-plane'] }, () => {
  afterAll(() => cleanupItems(hashTableDef.name, keys))

  it('accepts REMOVE and DELETE through a nested path, and creates nothing', async () => {
    const pk = 'pv-missing-item-accepted'
    keys.push({ pk: { S: pk } })
    const set = { ExpressionAttributeValues: { ':v': { SS: ['a'] } } }

    // The same paths are refused on an item that exists without the parent
    // attribute. With no item, there is nothing to take away and no error.
    await update(pk, 'REMOVE a.b')
    await update(pk, 'REMOVE b[1]')
    await update(pk, 'DELETE a.b :v', set)
    await update(pk, 'DELETE b[1] :v', set)

    // An update that only removes does not create the item either.
    expect(await stored(pk)).toBeUndefined()
  })
})

describe('UpdateItem — list index syntax', { tags: ['update-item', 'data-plane', 'negative-path'] }, () => {
  afterAll(() => cleanupItems(hashTableDef.name, keys))

  const syntaxError = (token: string, near: string): RegExp =>
    ending(`Invalid UpdateExpression: Syntax error; token: "${token}", near: "${near}"`)
  const outOfRange = (index: string): RegExp =>
    ending(`Invalid UpdateExpression: List index is not within the allowable range; index: [${index}]`)

  it('rejects a negative index as a syntax error', async () => {
    const pk = 'pv-index-negative'
    const before = { l: strings('a', 'b', 'c') }
    await seed(pk, before)

    await expectDynamoError(() => update(pk, 'SET l[-1] = :v', X), 'ValidationException', syntaxError('-', '[-1'))
    await expectDynamoError(() => update(pk, 'REMOVE l[-1]'), 'ValidationException', syntaxError('-', '[-1'))
    // On the right-hand side too: there is no counting from the end.
    await expectDynamoError(() => update(pk, 'SET x = l[-1]'), 'ValidationException', syntaxError('-', '[-1'))

    expect(await stored(pk)).toEqual(before)
  })

  it('rejects an index that is not a plain decimal integer', async () => {
    const pk = 'pv-index-non-numeric'
    const before = { l: strings('a', 'b', 'c') }
    await seed(pk, before)

    await expectDynamoError(() => update(pk, 'SET l[a] = :v', X), 'ValidationException', syntaxError('a', '[a]'))
    await expectDynamoError(() => update(pk, 'SET l[] = :v', X), 'ValidationException', syntaxError(']', '[] ='))
    await expectDynamoError(() => update(pk, 'SET l[1.5] = :v', X), 'ValidationException', syntaxError('.', '1.5'))
    // A leading zero is not an index either.
    await expectDynamoError(() => update(pk, 'SET l[01] = :v', X), 'ValidationException', syntaxError('1', '01]'))
    // Neither kind of placeholder can stand in for the number.
    await expectDynamoError(
      () => update(pk, 'SET l[:i] = :v', { ExpressionAttributeValues: { ':v': S('X'), ':i': N(0) } }),
      'ValidationException',
      syntaxError(':i', '[:i]'),
    )
    await expectDynamoError(
      () => update(pk, 'SET l[#i] = :v', { ...X, ExpressionAttributeNames: { '#i': '0' } }),
      'ValidationException',
      syntaxError('#i', '[#i]'),
    )

    expect(await stored(pk)).toEqual(before)
  })

  it('rejects an index above 2147483647 as out of the allowable range', async () => {
    const pk = 'pv-index-range'
    const before = { l: strings('a', 'b', 'c') }
    await seed(pk, before)
    const huge = '9'.repeat(30)

    await expectDynamoError(() => update(pk, 'SET l[2147483648] = :v', X), 'ValidationException', outOfRange('2147483648'))
    await expectDynamoError(() => update(pk, `SET l[${huge}] = :v`, X), 'ValidationException', outOfRange(huge))
    await expectDynamoError(() => update(pk, 'REMOVE l[2147483648]'), 'ValidationException', outOfRange('2147483648'))
    await expectDynamoError(() => update(pk, 'SET x = l[99999999999]'), 'ValidationException', outOfRange('99999999999'))

    expect(await stored(pk)).toEqual(before)
  })
})
