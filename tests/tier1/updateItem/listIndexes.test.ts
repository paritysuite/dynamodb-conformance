import {
  PutItemCommand,
  GetItemCommand,
  UpdateItemCommand,
  type AttributeValue,
  type UpdateItemCommandInput,
  type UpdateItemCommandOutput,
} from '@aws-sdk/client-dynamodb'
import { ddb } from '../../../src/client.js'
import { declareTables, hashTableDef, cleanupItems } from '../../../src/helpers.js'

declareTables(hashTableDef)

// How an UpdateExpression treats a list index. Every clause of one expression
// addresses the list as it stood before the update, an index past the end
// appends instead of padding, and UPDATED_OLD / UPDATED_NEW return only the
// elements a clause named, packed into a list of their own.
// Captured in eu-west-2 and us-west-2, 2026-11-29.

type Attrs = Record<string, AttributeValue>
type UpdateExtra = Omit<UpdateItemCommandInput, 'TableName' | 'Key' | 'UpdateExpression'>

const S = (s: string): AttributeValue => ({ S: s })
const N = (n: number): AttributeValue => ({ N: String(n) })
const strings = (...xs: string[]): AttributeValue => ({ L: xs.map(S) })
const numbers = (...xs: number[]): AttributeValue => ({ L: xs.map(N) })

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

/** A set's members in a fixed order, since DynamoDB promises none. */
const members = (v: AttributeValue | undefined): string[] => [...(v?.SS ?? [])].sort()

describe('UpdateItem — SET on a list index', { tags: ['update-item', 'data-plane'] }, () => {
  afterAll(() => cleanupItems(hashTableDef.name, keys))

  // ported from aws-emulator-evaluation-suite: dynamodb/deep-dynamodb-2-set-list-index-replaces-in-place
  it('replaces an in-bounds element in place', async () => {
    const pk = 'li-set-in-place'
    await seed(pk, { l: strings('a', 'b', 'c', 'd', 'e') })

    const first = await update(pk, 'SET l[0] = :v', {
      ExpressionAttributeValues: { ':v': S('X') },
      ReturnValues: 'ALL_NEW',
    })
    // Nothing is inserted and nothing shifts: the list keeps its five elements.
    expect(first.Attributes).toEqual({ pk: S(pk), l: strings('X', 'b', 'c', 'd', 'e') })

    await update(pk, 'SET l[3] = :v', { ExpressionAttributeValues: { ':v': S('Y') } })
    expect(await stored(pk)).toEqual({ l: strings('X', 'b', 'c', 'Y', 'e') })
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/deep-dynamodb-2-set-list-index-replaces-in-place
  it('addresses an inner list through two indexes, at the top level and inside a map', async () => {
    const pk = 'li-set-list-of-lists'
    await seed(pk, {
      ll: { L: [strings('p', 'q'), S('r')] },
      m: { M: { l: { L: [strings('p', 'q'), S('r')] } } },
    })

    await update(pk, 'SET ll[0][1] = :v', { ExpressionAttributeValues: { ':v': S('Q') } })
    await update(pk, 'SET m.l[0][1] = :v', { ExpressionAttributeValues: { ':v': S('Q') } })
    // Past the end of the inner list, the value is appended to the inner list.
    await update(pk, 'SET m.l[0][9] = :v', { ExpressionAttributeValues: { ':v': S('Z') } })

    expect(await stored(pk)).toEqual({
      ll: { L: [strings('p', 'Q'), S('r')] },
      m: { M: { l: { L: [strings('p', 'Q', 'Z'), S('r')] } } },
    })
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/deep-dynamodb-2-set-list-index-out-of-bounds-appends
  it('appends two out-of-bounds indexes in ascending index order', async () => {
    const pk = 'li-set-two-oob'
    await seed(pk, { l: strings('a', 'b', 'c', 'd', 'e') })

    // l[99] is written first and l[98] second, yet Y lands ahead of X: the
    // appends are ordered by index, not by where the clause sits.
    await update(pk, 'SET l[99] = :x, l[98] = :y', {
      ExpressionAttributeValues: { ':x': S('X'), ':y': S('Y') },
    })

    expect(await stored(pk)).toEqual({ l: strings('a', 'b', 'c', 'd', 'e', 'Y', 'X') })
  })

  it('orders three out-of-bounds appends by index beside an in-bounds replacement', async () => {
    const pk = 'li-set-three-oob'
    await seed(pk, { l: strings('a', 'b', 'c', 'd', 'e') })

    await update(pk, 'SET l[7] = :seven, l[5] = :five, l[1] = :one, l[6] = :six', {
      ExpressionAttributeValues: { ':seven': S('7'), ':five': S('5'), ':one': S('1'), ':six': S('6') },
    })

    expect(await stored(pk)).toEqual({ l: strings('a', '1', 'c', 'd', 'e', '5', '6', '7') })
  })

  it('accepts 2147483647 as an index and appends', async () => {
    const pk = 'li-set-max-index'
    await seed(pk, { l: strings('a') })

    // The largest index the expression grammar accepts. One more is refused
    // before the item is read; pathValidation.test.ts pins that message.
    await update(pk, 'SET l[2147483647] = :v', { ExpressionAttributeValues: { ':v': S('X') } })

    expect(await stored(pk)).toEqual({ l: strings('a', 'X') })
  })

  it('accepts whitespace inside and before the brackets', async () => {
    const pk = 'li-set-whitespace'
    await seed(pk, { l: strings('a', 'b', 'c'), m: { L: [strings('p', 'q')] } })

    await update(pk, 'SET l[ 1 ] = :v', { ExpressionAttributeValues: { ':v': S('X') } })
    await update(pk, 'SET l [2] = :v', { ExpressionAttributeValues: { ':v': S('Y') } })
    await update(pk, 'SET m[0] [1] = :v', { ExpressionAttributeValues: { ':v': S('Q') } })

    expect(await stored(pk)).toEqual({ l: strings('a', 'X', 'Y'), m: { L: [strings('p', 'Q')] } })
  })
})

describe('UpdateItem — REMOVE on a list index', { tags: ['update-item', 'data-plane'] }, () => {
  afterAll(() => cleanupItems(hashTableDef.name, keys))

  // ported from aws-emulator-evaluation-suite: dynamodb/deep-dynamodb-2-remove-list-index-out-of-bounds-is-noop
  it('ignores an index past the end, alone or beside an in-bounds one', async () => {
    const pk = 'li-remove-oob'
    await seed(pk, { l: strings('a', 'b', 'c', 'd', 'e') })

    const res = await update(pk, 'REMOVE l[99]', { ReturnValues: 'ALL_NEW' })
    // Not an error, and not clamped to the last element.
    expect(res.Attributes).toEqual({ pk: S(pk), l: strings('a', 'b', 'c', 'd', 'e') })
    expect(await stored(pk)).toEqual({ l: strings('a', 'b', 'c', 'd', 'e') })

    await update(pk, 'REMOVE l[99], l[0]')
    expect(await stored(pk)).toEqual({ l: strings('b', 'c', 'd', 'e') })
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/deep-dynamodb-2-remove-list-indices-resolve-against-original
  it('resolves several indexes against the original list, in either order', async () => {
    const adjacent = 'li-remove-adjacent'
    const ascending = 'li-remove-ascending'
    const descending = 'li-remove-descending'
    await seed(adjacent, { l: strings('a', 'b', 'c', 'd', 'e') })
    await seed(ascending, { l: strings('a', 'b', 'c', 'd') })
    await seed(descending, { l: strings('a', 'b', 'c', 'd') })

    const res = await update(adjacent, 'REMOVE l[1], l[2]', { ReturnValues: 'ALL_NEW' })
    await update(ascending, 'REMOVE l[0], l[2]')
    await update(descending, 'REMOVE l[2], l[0]')

    // b and c go. Removing l[1] and then l[2] of what was left would take b and d.
    expect(res.Attributes).toEqual({ pk: S(adjacent), l: strings('a', 'd', 'e') })
    expect(await stored(ascending)).toEqual({ l: strings('b', 'd') })
    expect(await stored(descending)).toEqual({ l: strings('b', 'd') })
  })

  it('leaves an empty list when every index is removed', async () => {
    const pk = 'li-remove-all'
    await seed(pk, { l: strings('a', 'b') })

    await update(pk, 'REMOVE l[0], l[1]')

    // The attribute stays, holding an empty list.
    expect(await stored(pk)).toEqual({ l: { L: [] } })
  })
})

describe('UpdateItem — list-index clauses read the pre-image', { tags: ['update-item', 'data-plane'] }, () => {
  afterAll(() => cleanupItems(hashTableDef.name, keys))

  // ported from aws-emulator-evaluation-suite: dynamodb/deep-dynamodb-2-list-index-clauses-read-one-pre-image
  it('swaps two elements with SET l[0] = l[1], l[1] = l[0]', async () => {
    const pk = 'li-pre-swap'
    await seed(pk, { l: strings('a', 'b', 'c', 'd', 'e') })

    const res = await update(pk, 'SET l[0] = l[1], l[1] = l[0]', { ReturnValues: 'UPDATED_NEW' })

    // [b, b, ...] would mean the second clause read the l[0] the first had written.
    expect(res.Attributes).toEqual({ l: strings('b', 'a') })
    expect(await stored(pk)).toEqual({ l: strings('b', 'a', 'c', 'd', 'e') })
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/deep-dynamodb-2-list-index-clauses-read-one-pre-image
  it('addresses the original indexes when REMOVE and SET name the same list', async () => {
    const removeFirst = 'li-pre-remove-set'
    const setFirst = 'li-pre-set-remove'
    await seed(removeFirst, { l: strings('a', 'b', 'c', 'd', 'e') })
    await seed(setFirst, { l: strings('a', 'b', 'c', 'd', 'e') })

    await update(removeFirst, 'REMOVE l[0] SET l[1] = :v', { ExpressionAttributeValues: { ':v': S('X') } })
    await update(setFirst, 'SET l[1] = :v REMOVE l[0]', { ExpressionAttributeValues: { ':v': S('X') } })

    // The original b is replaced and the original a removed, in either clause
    // order. [b, X, d, e] would mean the REMOVE shifted the list first.
    expect(await stored(removeFirst)).toEqual({ l: strings('X', 'c', 'd', 'e') })
    expect(await stored(setFirst)).toEqual({ l: strings('X', 'c', 'd', 'e') })
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/deep-dynamodb-2-list-index-clauses-read-one-pre-image
  it('reads an element of the old list while another clause rewrites the list', async () => {
    const pk = 'li-pre-read'
    await seed(pk, { l: strings('a', 'b', 'c', 'd', 'e') })

    await update(pk, 'SET l = list_append(:z, l), last_seen = l[4]', {
      ExpressionAttributeValues: { ':z': strings('Z') },
    })

    // l[4] is e in the old list and d once Z has been prepended.
    expect(await stored(pk)).toEqual({ l: strings('Z', 'a', 'b', 'c', 'd', 'e'), last_seen: S('e') })
  })
})

describe('UpdateItem — ReturnValues for a list index', { tags: ['update-item', 'data-plane'] }, () => {
  afterAll(() => cleanupItems(hashTableDef.name, keys))

  // ported from aws-emulator-evaluation-suite: dynamodb/update-item-updated-new-old-rebuild-nested-leaves-only
  it('UPDATED_OLD and UPDATED_NEW after SET l[i] return a one-element list', async () => {
    const pk = 'li-rv-set'
    await seed(pk, { l: strings('x0', 'x1', 'x2'), other: S('keep') })

    const old = await update(pk, 'SET l[1] = :v', {
      ExpressionAttributeValues: { ':v': S('y1') },
      ReturnValues: 'UPDATED_OLD',
    })
    // Only the touched element: not the list it sits in, and not its position.
    expect(old.Attributes).toEqual({ l: strings('x1') })

    const fresh = await update(pk, 'SET l[1] = :v', {
      ExpressionAttributeValues: { ':v': S('z1') },
      ReturnValues: 'UPDATED_NEW',
    })
    expect(fresh.Attributes).toEqual({ l: strings('z1') })
    expect(await stored(pk)).toEqual({ l: strings('x0', 'z1', 'x2'), other: S('keep') })
  })

  it('ALL_OLD and ALL_NEW return the whole item, for an in-bounds SET and for an append', async () => {
    const pk = 'li-rv-set-all'
    await seed(pk, { l: strings('x0', 'x1', 'x2'), other: S('keep') })

    const old = await update(pk, 'SET l[1] = :v', {
      ExpressionAttributeValues: { ':v': S('y1') },
      ReturnValues: 'ALL_OLD',
    })
    expect(old.Attributes).toEqual({ pk: S(pk), l: strings('x0', 'x1', 'x2'), other: S('keep') })

    const appendedOld = await update(pk, 'SET l[10] = :v', {
      ExpressionAttributeValues: { ':v': S('w') },
      ReturnValues: 'ALL_OLD',
    })
    expect(appendedOld.Attributes).toEqual({ pk: S(pk), l: strings('x0', 'y1', 'x2'), other: S('keep') })

    const appendedNew = await update(pk, 'SET l[10] = :v', {
      ExpressionAttributeValues: { ':v': S('v') },
      ReturnValues: 'ALL_NEW',
    })
    expect(appendedNew.Attributes).toEqual({ pk: S(pk), l: strings('x0', 'y1', 'x2', 'w', 'v'), other: S('keep') })
  })

  it('returns the elements of two SET clauses in index order', async () => {
    const newImage = 'li-rv-two-new'
    const oldImage = 'li-rv-two-old'
    await seed(newImage, { l: strings('x0', 'x1', 'x2', 'x3') })
    await seed(oldImage, { l: strings('x0', 'x1', 'x2', 'x3') })
    const values = { ExpressionAttributeValues: { ':a': S('A'), ':b': S('B') } }

    // l[2] is written ahead of l[0], and both images still lead with index 0.
    const fresh = await update(newImage, 'SET l[2] = :b, l[0] = :a', { ...values, ReturnValues: 'UPDATED_NEW' })
    const old = await update(oldImage, 'SET l[2] = :b, l[0] = :a', { ...values, ReturnValues: 'UPDATED_OLD' })

    expect(fresh.Attributes).toEqual({ l: strings('A', 'B') })
    expect(old.Attributes).toEqual({ l: strings('x0', 'x2') })
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/list-index-past-end-set-appends-and-remove-shifts
  it('UPDATED_NEW and UPDATED_OLD after an out-of-bounds SET return no Attributes', async () => {
    const newImage = 'li-rv-oob-new'
    const oldImage = 'li-rv-oob-old'
    await seed(newImage, { l: strings('x', 'y', 'z') })
    await seed(oldImage, { l: strings('x', 'y', 'z') })

    const fresh = await update(newImage, 'SET l[10] = :v', {
      ExpressionAttributeValues: { ':v': S('w') },
      ReturnValues: 'UPDATED_NEW',
    })
    const old = await update(oldImage, 'SET l[10] = :v', {
      ExpressionAttributeValues: { ':v': S('w') },
      ReturnValues: 'UPDATED_OLD',
    })

    // The value is stored at l[3]. Nothing lives at l[10] before or after the
    // write, and l[10] is the path the images are built from.
    expect(fresh.Attributes).toBeUndefined()
    expect(old.Attributes).toBeUndefined()
    expect(await stored(newImage)).toEqual({ l: strings('x', 'y', 'z', 'w') })
    expect(await stored(oldImage)).toEqual({ l: strings('x', 'y', 'z', 'w') })
  })

  it('UPDATED_NEW after SET at the index one past the end returns the appended element', async () => {
    const pk = 'li-rv-at-length'
    await seed(pk, { l: strings('x0', 'x1') })

    const res = await update(pk, 'SET l[2] = :v', {
      ExpressionAttributeValues: { ':v': S('B') },
      ReturnValues: 'UPDATED_NEW',
    })

    // The one append whose named index is where the value ends up, so the new
    // image has something at that path.
    expect(res.Attributes).toEqual({ l: strings('B') })
    expect(await stored(pk)).toEqual({ l: strings('x0', 'x1', 'B') })
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/update-item-many-clause-combo-updated-new-omits-out-of-bounds-list-append
  it('UPDATED_NEW leaves an out-of-bounds append out of a many-clause update', async () => {
    const pk = 'li-rv-combo'
    await seed(pk, {
      a: numbers(1, 2),
      info: { M: { visits: N(5), tmp: S('old') } },
      tags: { SS: ['alpha', 'beta', 'gamma'] },
    })

    const res = await update(
      pk,
      'SET a[0] = a[0] + :inc, a[9] = :append ADD info.visits :one REMOVE info.tmp DELETE tags :rm',
      {
        ExpressionAttributeValues: {
          ':inc': N(5),
          ':append': N(100),
          ':one': N(1),
          ':rm': { SS: ['alpha'] },
        },
        ReturnValues: 'UPDATED_NEW',
      },
    )

    // a holds only the in-bounds element: the 100 appended at a[2] is stored
    // but not returned. The REMOVE contributes nothing, and ADD and DELETE
    // return what they left behind.
    expect(res.Attributes!.a).toEqual(numbers(6))
    expect(res.Attributes!.info).toEqual({ M: { visits: N(6) } })
    expect(members(res.Attributes!.tags)).toEqual(['beta', 'gamma'])
    expect(Object.keys(res.Attributes!).sort()).toEqual(['a', 'info', 'tags'])

    const after = await stored(pk)
    expect(after!.a).toEqual(numbers(6, 2, 100))
    expect(after!.info).toEqual({ M: { visits: N(6) } })
    expect(members(after!.tags)).toEqual(['beta', 'gamma'])
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/list-index-past-end-set-appends-and-remove-shifts
  it('UPDATED_NEW after REMOVE l[i] returns the element that moved into that index, if one did', async () => {
    const pk = 'li-rv-remove-new'
    await seed(pk, { l: strings('x', 'y', 'z') })

    const middle = await update(pk, 'REMOVE l[1]', { ReturnValues: 'UPDATED_NEW' })
    expect(middle.Attributes).toEqual({ l: strings('z') })
    expect(await stored(pk)).toEqual({ l: strings('x', 'z') })

    // Removing the last element moves nothing into its index, so the new
    // image has nothing at that path.
    const last = await update(pk, 'REMOVE l[1]', { ReturnValues: 'UPDATED_NEW' })
    expect(last.Attributes).toBeUndefined()
    expect(await stored(pk)).toEqual({ l: strings('x') })
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/update-item-return-values-pin-deep-nested-leaf-updates
  it('UPDATED_OLD after REMOVE l[i] returns the removed element', async () => {
    const pk = 'li-rv-remove-old'
    await seed(pk, { l: strings('a0', 'a1', 'a2'), side: S('keep') })

    const res = await update(pk, 'REMOVE l[1]', { ReturnValues: 'UPDATED_OLD' })

    expect(res.Attributes).toEqual({ l: strings('a1') })
    expect(await stored(pk)).toEqual({ l: strings('a0', 'a2'), side: S('keep') })
  })

  it('reads the images of a two-index REMOVE at the original positions, and returns none past the end', async () => {
    const newImage = 'li-rv-remove-two-new'
    const oldImage = 'li-rv-remove-two-old'
    await seed(newImage, { l: strings('a', 'b', 'c', 'd') })
    await seed(oldImage, { l: strings('a', 'b', 'c', 'd') })

    const fresh = await update(newImage, 'REMOVE l[0], l[2]', { ReturnValues: 'UPDATED_NEW' })
    const old = await update(oldImage, 'REMOVE l[0], l[2]', { ReturnValues: 'UPDATED_OLD' })

    // The list becomes [b, d]. Index 0 now holds b and index 2 holds nothing,
    // so the new image is [b]; the old image is what sat at 0 and 2.
    expect(fresh.Attributes).toEqual({ l: strings('b') })
    expect(old.Attributes).toEqual({ l: strings('a', 'c') })

    const pastEndNew = await update(newImage, 'REMOVE l[9]', { ReturnValues: 'UPDATED_NEW' })
    const pastEndOld = await update(oldImage, 'REMOVE l[9]', { ReturnValues: 'UPDATED_OLD' })
    expect(pastEndNew.Attributes).toBeUndefined()
    expect(pastEndOld.Attributes).toBeUndefined()
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/update-item-set-through-list-element-into-aliased-map-child
  it('rebuilds a list element around the one child SET l[i].child touched', async () => {
    const pk = 'li-rv-child'
    const element = (status: string, note: string): AttributeValue => ({ M: { status: S(status), note: S(note) } })
    const before = { l: { L: [element('open', 'n0'), element('pending', 'n1'), element('closed', 'n2')] }, other: S('keep') }
    await seed(pk, before)

    const updatedOld = await update(pk, 'SET #l[1].#n = :v', {
      ExpressionAttributeNames: { '#l': 'l', '#n': 'note' },
      ExpressionAttributeValues: { ':v': S('n1-updated') },
      ReturnValues: 'UPDATED_OLD',
    })
    // A one-element list holding a map with only the touched child: the
    // sibling `status` and the other two elements are left out.
    expect(updatedOld.Attributes).toEqual({ l: { L: [{ M: { note: S('n1') } }] } })

    const updatedNew = await update(pk, 'SET #l[2].#k = :v', {
      ExpressionAttributeNames: { '#l': 'l', '#k': 'status' },
      ExpressionAttributeValues: { ':v': S('reopened') },
      ReturnValues: 'UPDATED_NEW',
    })
    expect(updatedNew.Attributes).toEqual({ l: { L: [{ M: { status: S('reopened') } }] } })

    const afterTwo = {
      pk: S(pk),
      l: { L: [element('open', 'n0'), element('pending', 'n1-updated'), element('reopened', 'n2')] },
      other: S('keep'),
    }
    const allOld = await update(pk, 'SET l[0].#k = :v', {
      ExpressionAttributeNames: { '#k': 'status' },
      ExpressionAttributeValues: { ':v': S('closed-final') },
      ReturnValues: 'ALL_OLD',
    })
    expect(allOld.Attributes).toEqual(afterTwo)

    const allNew = await update(pk, 'SET l[1].#n = :v', {
      ExpressionAttributeNames: { '#n': 'note' },
      ExpressionAttributeValues: { ':v': S('n1-final') },
      ReturnValues: 'ALL_NEW',
    })
    expect(allNew.Attributes).toEqual({
      pk: S(pk),
      l: { L: [element('closed-final', 'n0'), element('pending', 'n1-final'), element('reopened', 'n2')] },
      other: S('keep'),
    })
  })

  it('rebuilds every level of a path through a map into a list, and through a list of lists', async () => {
    const pk = 'li-rv-nested'
    await seed(pk, {
      m: { M: { l: strings('p', 'q'), k: S('k') } },
      ll: { L: [strings('p', 'q'), S('r')] },
      lm: { L: [{ M: { a: S('1'), b: S('2') } }] },
    })

    const mapOld = await update(pk, 'SET m.l[1] = :v', {
      ExpressionAttributeValues: { ':v': S('Q') },
      ReturnValues: 'UPDATED_OLD',
    })
    expect(mapOld.Attributes).toEqual({ m: { M: { l: strings('q') } } })

    const mapNew = await update(pk, 'SET m.l[0] = :v', {
      ExpressionAttributeValues: { ':v': S('P') },
      ReturnValues: 'UPDATED_NEW',
    })
    expect(mapNew.Attributes).toEqual({ m: { M: { l: strings('P') } } })

    const listNew = await update(pk, 'SET ll[0][1] = :v', {
      ExpressionAttributeValues: { ':v': S('Q') },
      ReturnValues: 'UPDATED_NEW',
    })
    expect(listNew.Attributes).toEqual({ ll: { L: [strings('Q')] } })

    // A REMOVE has an old value to rebuild and no new one.
    const removedOld = await update(pk, 'REMOVE lm[0].a', { ReturnValues: 'UPDATED_OLD' })
    expect(removedOld.Attributes).toEqual({ lm: { L: [{ M: { a: S('1') } }] } })
    const removedNew = await update(pk, 'REMOVE lm[0].b', { ReturnValues: 'UPDATED_NEW' })
    expect(removedNew.Attributes).toBeUndefined()
  })

  // ported from aws-emulator-evaluation-suite: dynamodb/update-item-return-values-omit-attributes-when-no-value-qualifies
  it('UPDATED_OLD after SET of a new attribute on an existing item returns no Attributes', async () => {
    const pk = 'li-rv-new-attribute'
    await seed(pk, { keep: S('old') })

    const res = await update(pk, 'SET fresh = :f', {
      ExpressionAttributeValues: { ':f': S('new') },
      ReturnValues: 'UPDATED_OLD',
    })

    // The item exists, but the attribute the SET named had no old value.
    expect(res.Attributes).toBeUndefined()
    expect(await stored(pk)).toEqual({ keep: S('old'), fresh: S('new') })
  })
})

describe('UpdateItem — ADD and DELETE through a list index or nested path', { tags: ['update-item', 'data-plane'] }, () => {
  afterAll(() => cleanupItems(hashTableDef.name, keys))

  // ported from aws-emulator-evaluation-suite: dynamodb/update-item-add-on-list-index-arithmetic-vs-append-past-end
  it('ADD adds to an in-bounds numeric element and appends its operand past the end', async () => {
    const inBounds = 'li-add-in-bounds'
    const number = 'li-add-oob-number'
    const set = 'li-add-oob-set'
    await seed(inBounds, { a: numbers(10, 20, 30) })
    await seed(number, { a: numbers(10, 20, 30) })
    await seed(set, { a: numbers(10) })

    const res = await update(inBounds, 'ADD a[0] :v', {
      ExpressionAttributeValues: { ':v': N(5) },
      ReturnValues: 'ALL_NEW',
    })
    expect(res.Attributes).toEqual({ pk: S(inBounds), a: numbers(15, 20, 30) })

    // Past the end there is no element to add to, so the operand is stored as
    // it is. Nothing at that slot ties its type to the rest of the list.
    await update(number, 'ADD a[99] :v', { ExpressionAttributeValues: { ':v': N(5) } })
    await update(set, 'ADD a[9] :v', { ExpressionAttributeValues: { ':v': { SS: ['x'] } } })
    expect(await stored(number)).toEqual({ a: numbers(10, 20, 30, 5) })
    expect(await stored(set)).toEqual({ a: { L: [N(10), { SS: ['x'] }] } })
  })

  it('ADD returns the touched element under UPDATED_OLD and UPDATED_NEW, and nothing for an append', async () => {
    const pk = 'li-add-return-values'
    await seed(pk, { l: numbers(10, 20) })

    const old = await update(pk, 'ADD l[1] :n', { ExpressionAttributeValues: { ':n': N(5) }, ReturnValues: 'UPDATED_OLD' })
    expect(old.Attributes).toEqual({ l: numbers(20) })

    const fresh = await update(pk, 'ADD l[1] :n', { ExpressionAttributeValues: { ':n': N(5) }, ReturnValues: 'UPDATED_NEW' })
    expect(fresh.Attributes).toEqual({ l: numbers(30) })

    const appended = await update(pk, 'ADD l[9] :n', { ExpressionAttributeValues: { ':n': N(1) }, ReturnValues: 'UPDATED_NEW' })
    expect(appended.Attributes).toBeUndefined()
    expect(await stored(pk)).toEqual({ l: numbers(10, 30, 1) })
  })

  it('ADD through a nested path adds to a number, unions a set and creates a missing leaf', async () => {
    const pk = 'li-add-nested-path'
    await seed(pk, {
      m: { M: { n: N(1), s: { SS: ['a'] } } },
      l: { L: [{ M: { n: N(1) } }, { SS: ['a'] }] },
    })

    await update(pk, 'ADD m.n :two', { ExpressionAttributeValues: { ':two': N(2) } })
    await update(pk, 'ADD m.s :b', { ExpressionAttributeValues: { ':b': { SS: ['b'] } } })
    await update(pk, 'ADD m.fresh :two', { ExpressionAttributeValues: { ':two': N(2) } })
    await update(pk, 'ADD l[0].n :two', { ExpressionAttributeValues: { ':two': N(2) } })
    await update(pk, 'ADD l[1] :b', { ExpressionAttributeValues: { ':b': { SS: ['b'] } } })

    const after = await stored(pk)
    expect(after!.m.M!.n).toEqual(N(3))
    expect(members(after!.m.M!.s)).toEqual(['a', 'b'])
    // The parent map exists, so a missing leaf is created as it would be at the top level.
    expect(after!.m.M!.fresh).toEqual(N(2))
    expect(after!.l.L![0]).toEqual({ M: { n: N(3) } })
    expect(members(after!.l.L![1])).toEqual(['a', 'b'])
  })

  it('DELETE through a map path removes members, and removes the leaf with its last member', async () => {
    const pk = 'li-delete-map-path'
    await seed(pk, { m: { M: { s: { SS: ['a', 'b'] }, k: S('k') } } })

    await update(pk, 'DELETE m.s :v', { ExpressionAttributeValues: { ':v': { SS: ['a'] } } })
    expect(await stored(pk)).toEqual({ m: { M: { s: { SS: ['b'] }, k: S('k') } } })

    await update(pk, 'DELETE m.s :v', { ExpressionAttributeValues: { ':v': { SS: ['b'] } } })
    expect(await stored(pk)).toEqual({ m: { M: { k: S('k') } } })

    // With the leaf gone, the same DELETE has nothing to do and is not an error.
    await update(pk, 'DELETE m.s :v', { ExpressionAttributeValues: { ':v': { SS: ['b'] } } })
    expect(await stored(pk)).toEqual({ m: { M: { k: S('k') } } })
  })

  it('DELETE through a list index removes members, and removes the element with its last member', async () => {
    const pk = 'li-delete-list-index'
    await seed(pk, { l: { L: [{ SS: ['a', 'b'] }, S('s')] } })

    const first = await update(pk, 'DELETE l[0] :v', {
      ExpressionAttributeValues: { ':v': { SS: ['a'] } },
      ReturnValues: 'UPDATED_NEW',
    })
    expect(first.Attributes).toEqual({ l: { L: [{ SS: ['b'] }] } })

    const second = await update(pk, 'DELETE l[0] :v', {
      ExpressionAttributeValues: { ':v': { SS: ['b'] } },
      ReturnValues: 'UPDATED_NEW',
    })
    // An emptied set cannot stay, so the element goes and the tail shifts
    // left, as it does for REMOVE. The new image shows what moved into l[0].
    expect(second.Attributes).toEqual({ l: strings('s') })
    expect(await stored(pk)).toEqual({ l: strings('s') })

    // Past the end there is nothing to delete from, and that is not an error.
    await update(pk, 'DELETE l[9] :v', { ExpressionAttributeValues: { ':v': { SS: ['a'] } } })
    expect(await stored(pk)).toEqual({ l: strings('s') })
  })
})
