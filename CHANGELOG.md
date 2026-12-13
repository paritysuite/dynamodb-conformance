# Conformance suite history

A dated log of how the conformance test suite has grown: tests added, tiers
broadened, and targets brought into the run. Newest first.

Work lands its notes under `## Unreleased` as it merges. The release gives that
section its date and version, so several branches can write ahead of one.

## Unreleased

## 2026-12-13 (4.1.0)

eu-west-2 has moved `BatchWriteItem` onto the validation framework when a
`RequestItems` key is another account's table ARN. An unknown
`ReturnConsumedCapacity` or `ReturnItemCollectionMetrics` is now reported as a
`ValidationException` ahead of the account check, where it used to be
`AccessDeniedException`. A capture of every region on 2026-12-13 found 30
answering regions doing the same and ap-southeast-3, me-central-1 and us-east-1
still checking the account first. Each case is now its own test with a split
row, `batch-write-item-another-account-capacity-enum` and
`batch-write-item-another-account-metrics-enum`, pinned to eu-west-2.

An empty request list and a list of 26 requests have moved the same way, but
the new message names the table's ARN, which carries the region, so no split
row can record it. Those two cases are dropped until every region answers
alike. A duplicate request and an item missing its key still answer
`AccessDeniedException` everywhere, and keep their test.

AWS is rolling out new wording for `PutResourcePolicy` with
`ExpectedRevisionId` set to `NO_POLICY` on a table that already has a policy.
Since 2026-12-13 a request in any region can get the old sentence or "Requested
policy update expecting none to be present for table T, but a policy exists with
revision id R.", and the merge commit's ground-truth run got the new one twice.
Until the regions settle, the `NO_POLICY` assertions on Put and Delete check
what both wordings share: the prefix, the table name and the current revision
id.

## 2026-12-05 (4.0.0)

**Read this first if you consume the JSON.** The data endpoints go from schema 4
to schema 5, because grading criteria version 2 changes what fields you already
read mean on an emulator row. A test that got no answer (`indeterminate`) now
counts as a fail:

- `divergence` is `(failed + indeterminate) / total`, where it was
  `failed / total`.
- `coverage` is `(passed + failed + indeterminate) / total`, where it was
  `(passed + failed) / total`, and `counts.implemented` counts the unanswered
  tests the same way.
- `correctness`, and each region's `rate` on the latest endpoint, is
  `passed / (passed + failed + indeterminate)`, where the denominator left the
  unanswered tests out.
- A row with some tests unanswered used to publish null figures and no letter.
  It now publishes numbers and a grade. Only a run that got no answer at all
  still publishes nulls.

The same formulas apply to each tier, operation area and region of an emulator
row, not only to its headline.

Real DynamoDB keeps the earlier rule, overall and in each region: a test it
gives no answer to counts neither for nor against it, and any such test leaves
its figures null. Two kinds of test now count under `indeterminate` that did
not before. A test that ran past its time limit used to count under `failed`,
on every target, so on real DynamoDB one now withholds the figures. On an
emulator, a test that never started because its setup failed used to count
under `skipped`. Both are described below. A consumer on schema 4 should
recompute anything it derived from these fields with the formulas above, which
`metrics.grade.unanswered` also carries, and stop reading a null figure as a
sign that some tests got no answer.

The suite now races requests against each other. Until now every write test
sent one request at a time, so a target that lost an update or let two
conditional writes through the same guard could still pass. 23 new tests send up
to 16 requests at one item together and assert what has to hold whichever order
they land in: every `ADD` and `list_append` is applied, `SET`s that each write
their own map key and list element all land, a version guard lets one writer
through per round, each refused writer is handed the winner's item under
`ReturnValuesOnConditionCheckFailure`, and colliding puts and deletes return
each old item exactly once. For transactions they assert that a cancelled
transaction writes nothing, that an increment is counted if and only if its
request was accepted, that one `ClientRequestToken` submitted eight times at once
applies once, and that `TransactGetItems` never sees half of a transfer. Two
PartiQL tests and one for six concurrent `CreateTable` calls on one name round it
off. Verified against real AWS in eu-west-2 and us-west-2.

`ConsumedCapacity` figures are now pinned to the byte. 53 new tests put items
either side of a rounding step and assert the units charged: a read steps at
4,096 and 4,097 bytes and a write at 1,024 and 1,025, with Number, Binary,
Boolean, Null, List and Map members sized exactly; an eventually consistent read
costs half; a projection saves nothing; a key that holds no item costs the
minimum; an overwrite, a shrinking update and a delete are billed on the larger
image; and a refused conditional delete reports no capacity. Query rounds the
bytes it read once, where BatchGetItem and BatchWriteItem round each item first.
An index read is billed on what the index holds, plus each base item it has to
fetch for an unprojected attribute. Transactions cost twice the plain operation
at every size tested, and list one entry per table. Measured on real AWS in
eu-west-2 and us-west-2, with the same figures in both.

Query and Scan pages are now pinned at the 1 MB limit. A page ends on the item
that takes the data read past 1 MB, and that item is returned with its key as
the `LastEvaluatedKey`. 20 tests in `limits/pageBoundary` assert it for even and
uneven item sizes, for bytes held in attribute names, in both directions, from
an `ExclusiveStartKey`, and under a filter that matches nothing, a projection
and `Select: COUNT`, none of which moves the cut. The cut is not at a fixed
byte on real AWS: the same items under two partition keys of one table were cut
up to 10 KB short of 1 MB and 7 KB apart, so the fixtures keep 24,576 bytes clear
on each side. 23 tests of `Limit` and `ExclusiveStartKey` on Query and Scan and
one on ListTables go with them: walking a partition at several page sizes,
resuming from a key that was never written or has since been deleted, and the
refusals for a start key of the wrong type, shape or partition. A Query whose
`Limit` equals the number of matching items may or may not return a
`LastEvaluatedKey` on real AWS, by partition, so that test accepts either.
Verified in eu-west-2 and us-west-2.

UpdateItem through a list index is now covered edge by edge, in 49 tests. `SET`
at an index past the end appends, wherever the index points, and `REMOVE` past
the end does nothing. Every clause of one expression reads the list as it stood
before the update, so `SET l[0] = l[1], l[1] = l[0]` swaps two elements and two
`REMOVE` indexes are both resolved against the original positions. `UPDATED_OLD`
and `UPDATED_NEW` return only the elements a clause touched, rebuilt inside
their parents, and no `Attributes` when the write was an append. `ADD` and
`DELETE` work through an index or a nested path. The refusals are pinned with
their messages: two clauses naming one path or a path and its parent, a list
index on something that is not a list, a path through a scalar or a missing
parent, a negative or non-decimal index, and an index above 2147483647. A nested
`SET` or `ADD` on an item that does not exist is refused and creates nothing,
where `REMOVE` and `DELETE` are accepted and also create nothing. Verified
against real AWS in eu-west-2 and us-west-2.

A table's ARN is accepted wherever `TableName` is, and the suite now says so in
29 tests under `tier2/tableArn`. Items written by name are read by ARN and the
other way round, across the single-item operations, Query, Scan, the batch
operations and transactions, and a transaction naming one item by both
spellings is refused as a duplicate. `ConsumedCapacity.TableName` and the
BatchGetItem `Responses` key come back in the spelling the request used.
DescribeTable, UpdateTable, DeleteTable and the time-to-live operations take
the ARN too, and CreateTable given an ARN creates the table it names. An ARN
for another Region, for an index or a stream, or with a segment missing is
refused with its own message, and PartiQL does not accept an ARN as a table
name at all. Verified against real AWS in eu-west-2 and us-west-2.

UpdateItem on a key that holds no item creates the item only when the update
has a value to store. Eight tests pin it: `REMOVE` and `DELETE` on their own are
accepted, return no `Attributes` under any `ReturnValues` and leave the key
empty, alone, together or under a condition that holds; `ADD`, and a `SET`
beside a `REMOVE`, create the item; and a `DELETE` whose operand is not a set is
refused with its message and creates nothing. Two of the tests are the legacy
`AttributeUpdates` form of the same rule. Verified against real AWS in eu-west-2
and us-west-2.

An index added to a table that already holds items is now followed through its
whole build, in 19 tests, 18 of which share one build. UpdateTable answers with the
table `UPDATING` and the index `CREATING`, not yet backfilling. While the index
is being created a Query or Scan of it is refused as an index the table does
not have, a second create of the same name is `ResourceInUseException`, and a
write that gives the index key the wrong type is still accepted. DeleteTable is
refused with `ResourceInUseException` as well, and leaves the table and its
index in place; that test uses a table of its own. Once it is
`ACTIVE` the index holds every item that was there before, and the one written
during the build, and leaves out the items whose index key is missing or of the
wrong type. A left-out item cannot be updated at all until the update fixes its
key. Entries hold only the keys and the projected attributes, reads that name
an unprojected attribute are refused, and an entry moves when its key changes,
goes when the key or the item is removed, and stays put when a conditional
write is refused. The four tests of the creating phase skip on a target whose
index is `ACTIVE` at once, since the first test already records that. A target
that answers one of them with the "Only 1 online index can be created or deleted
simultaneously" refusal is marked wrong, not unobserved, although that refusal
is a `LimitExceededException`. Ten more
tests pin what UpdateTable refuses in the request: more than one index create
or delete in a call (counted before the indexes are looked up), throughput
missing on a provisioned table or present on an on-demand one, an `INCLUDE`
projection with no attributes and a `KEYS_ONLY` one with some, a key schema
with no `HASH` element, an attribute defined twice, and an `Update` of an index
the table does not have. One build took between 10 and 17 minutes. Verified
against real AWS in eu-west-2 and us-west-2.

A table that is still being created, or is being deleted, now has three tests.
UpdateTable and DeleteTable sent straight after CreateTable are refused with
`ResourceInUseException`, "Table is being created", and a second DeleteTable
sent while the first is still running is refused with "Table is being deleted".
Each test asks again of a fresh table, up to three times, when the table had
already left the state, and skips on a target whose tables are `ACTIVE` at once
or gone at once. Verified against real AWS in eu-west-2 and us-west-2.

The control-plane operations that only a cloud target answers have 77 more
tests. Resource policies (18): each `PutResourcePolicy` that changes the
document returns a new `RevisionId` and the same document returns the same one,
`ExpectedRevisionId` and its reserved `NO_POLICY` value are refused with their
exact messages when they do not hold, the stored document comes back compacted
and reordered, and the 20,480-byte limit is counted on the document as sent.
On-demand backups (20): what `DescribeBackup`, `ListBackups` and `DeleteBackup`
say about a backup before and after it is deleted, the refusals for a backup or
table that does not exist, `BackupInUseException` while a restore is running,
and a restored table that takes its key schema, billing mode and items from the
backup and starts without the source's tags, stream, TTL and deletion
protection. Continuous backups (16): the refusals around `UpdateContinuousBackups`
and `RestoreTableToPointInTime`, and one restore to the latest restorable time
followed until the table is `ACTIVE` and holds the source's items. Exports and
imports (12): one export and one import followed to `COMPLETED`, a replayed
`ClientToken`, and the refusals for an invalid export time, format or ARN.
Kinesis streaming destinations (7): a table with no destination reports an
empty list, a second Enable sent before the first has settled is refused, and
the refusals for a table or destination that does not exist. Contributor
insights (4): the refusals for a table that does not exist. The on-demand backup teardown
now deletes its tables before its backups, because a backup that is still being
restored from cannot be deleted and was being left behind. Verified against
real AWS in eu-west-2 and us-west-2.

The two backups files have moved off the gating run. `test:gating` now leaves
out `backups/onDemand` and `backups/continuous`, and `test:integrations` runs
them beside the export and Kinesis files, because a restore of a three-item
table has taken up to 14 minutes on real AWS. The on-demand describe that
restores carries the `slow` tag.

An update that has nothing to store has 21 more tests. A TransactWriteItems
`Update` with only `REMOVE` or `DELETE` on a key that holds no item commits and
creates nothing, as UpdateItem does, and creates the item once `SET` or `ADD`
has a value to store. `DELETE` with an operand that is not a set is refused
whatever the attribute holds, with the operand's type named; inside a
transaction that is a top-level `ValidationException` and not a cancellation,
where a set of another member type cancels the transaction. On a table with
secondary indexes an UpdateItem that stores nothing is billed 1 unit on the
table and nothing on any index, and still reports `ItemCollectionMetrics` for
the partition under `SIZE`. The legacy `Expected` comparator `NOT_CONTAINS`
refuses a write when the attribute or the item is missing, where the expression
`NOT contains()` lets the same write through. With one malformed key in each of
`ExpressionAttributeNames` and `ExpressionAttributeValues`, the name is the one
reported. Verified against real AWS in eu-west-2 and us-west-2.

A `ClientRequestToken` sent again with something about the request changed has
51 more tests, for TransactWriteItems and ExecuteTransaction. Changing
`ReturnConsumedCapacity` between `INDEXES`, `TOTAL` and off is refused with
`IdempotentParameterMismatchException` in every direction; only `NONE` and an
absent setting are interchangeable, and the same holds for
`ReturnItemCollectionMetrics`. A refusal leaves the token as it was: the first
request sent a third time is still a replay. A number spelt another way (`1`,
`1.0`, `1e0`), as a parameter, an `ExpressionAttributeValues` operand or a
literal in the statement, is the same request, and so is a statement that
differs only in spacing or keyword case; a different number is not. A table
named by its ARN in one request and by its name in the other is a replay, and
the replay's `ConsumedCapacity` spells `TableName` the way the replay did. An
exact replay on a table with indexes reports a read of the table and no index
lines. Verified against real AWS in eu-west-2 and us-west-2.

A stream that is disabled and enabled again now has 12 tests, in
`streams/history`. Enabling again gives the table a new stream ARN, and the new
stream starts empty: read to the end of every shard, it holds only what was
written after it was enabled. The earlier stream still describes, as `DISABLED`
with every shard closed, and still returns its own records; reading each of its
shards ends the shard, and an iterator taken before the disable ends the same
way. ListStreams with `TableName` lists both streams, newest first. A stream
ARN whose label the table never had is refused by DescribeStream and by
GetShardIterator, each with its own `ResourceNotFoundException` message, and so
is a shard asked for through the other stream's ARN. Verified against real AWS
in eu-west-2 and us-west-2.

Point-in-time recovery to a past moment has 10 more tests in
`backups/continuous`. Straight after enabling, both ends of the restorable
window report the second PITR was enabled. A `RestoreDateTime` before the
earliest restorable time, even by half a second, or a minute in the future, is
`InvalidRestoreTimeException`, and the time is checked before the target table
name. A restore to a time between two rounds of writes holds the items exactly
as they were then: the later write is absent, the later delete is undone and
the later update is not applied. A restore to `EarliestRestorableDateTime`
holds the items as they were when PITR was enabled. The two restores run side
by side from one source table, in the integrations run. Verified against real
AWS in eu-west-2 and us-west-2, one pair of restores in each.

Batches and table ARNs have 43 more tests. BatchGetItem counts its 100 keys,
and BatchWriteItem its 25 writes, across every table in the request: 100 and 25
shared between two tables are accepted and one more is refused. Each refusal is
placed against a second fault in the same request. An unknown enum and a
malformed table name are reported ahead of the count, as are a duplicate key
and a `ProjectionExpression` that does not parse on BatchGetItem; a key that
does not fit its table and a table that does not exist are not.
`ReturnItemCollectionMetrics: 'SIZE'` on BatchWriteItem reports one entry for
each item collection touched, a delete that removes nothing included, and
leaves out a table with no local secondary index. That map, like
`ConsumedCapacity` and `Responses`, is keyed the way the request named the
table, by name or by ARN. The ARN of a table in another account is
`AccessDeniedException` on every item, batch, transaction and table operation
tried. The other segments of the ARN, an unknown `ReturnConsumedCapacity` and
an expression that does not parse are judged first, except on BatchWriteItem,
which checks the account ahead of everything; a fault that needs the table's
key schema is never reached; and a request naming tables of two accounts is
refused as such. ListStreams does not take a table ARN. Verified against real
AWS in eu-west-2 and us-west-2.

The order of rows tied on an index key has 36 more tests. Rows tied on an
index's own key are told apart by the table key attributes the index key does
not hold. Where one is left out, the ties come back in the order a Scan walks
partitions keyed on that attribute's values, not in the order of the values:
for String, Number and Binary keys, on a global index, a local index and a
table with no sort key. Where a global index leaves out both, the order is
fixed but not one the tests can state, so they pin that every such index over
the same rows agrees. In every case descending is the exact reverse, a paged
read equals an unpaged one, and a Scan and a PartiQL read of the index agree
with a Query. PartiQL `ORDER BY` on the index partition key alone reads
descending whichever direction it names. Verified against real AWS in
eu-west-2 and us-west-2.

UpdateItem's size limit has 43 more tests in `limits/itemSizeBySurface`, from
a fresh measurement in eu-west-2 and us-west-2. Two limits apply, each 409,600
bytes, with one refusal for both. The finished item, key included, may not pass
it, and no clause, function, path or value type carries a charge of its own:
19 statement shapes, from two SET clauses to an `ADD` on a set and a SET
through list index 3, each finish at exactly 409,600. The statement may not
pass it either, summed over its SET and `ADD` clauses: every attribute name in
the target path, with aliases resolved and list indexes free, plus each value
operand as given, so arithmetic and `ADD` count the number given rather than
the result. `REMOVE` and `DELETE` clauses count nothing, and a statement that
does not grow an item already at the cap is accepted. `limits/nestingDepth`
has five more: a 33-level value used only in a condition is refused, an
`AttributeUpdates` PUT is refused at 32 levels and accepted at 31, and a SET,
directly or through `if_not_exists`, that would store a 32-level value is
refused.

SearchVectors has 18 more tests. In `vectorSearch/validation`, a condition is
checked for the table and then the index before its comparators: a missing
table is `ResourceNotFoundException` and a missing index names the index,
whatever the condition says. A range comparison on the HASH attribute, a range
on a String filter attribute and a condition that leaves out the HASH
attribute are each refused with their own message, the operator named as
written and the first one written when there are two. On a Number filter
attribute, two ranges, a range beside `=` and a comparison written value-first
are accepted and applied. In `vectorSearch/consumedCapacity`,
`VectorSearchRequestBytes` is floored at 1024, grows by each further result's
stored entry whether or not `ProjectionExpression` asks for it, and grows again
when the results carry their vector. Verified against real AWS in eu-west-2
and us-west-2.

Time to live, tags and table settings have 36 more tests. UpdateTimeToLive
refuses enabling TTL that is already enabled, disabling it when already
disabled, disabling it straight after enabling, and any change naming another
attribute, each with its own message; a 256-character attribute name and a
specification with a member missing are refused ahead of a table that does not
exist. TagResource reports 51 entries naming 50 keys as a repeated key, refuses
a call that would take a table past 50 tags while accepting one that overwrites
keys it holds, and reports too many tags or an `aws:` key ahead of a table that
does not exist; CreateTable refuses the same faults in `Tags` and creates
nothing. CreateTable refuses neither a billing mode nor throughput, a
`StreamViewType` or `SSEType` outside its enum, `SSEType` `AES256`, and a
`TableClass` outside its enum, which UpdateTable also refuses, leaving the table
as it was. DeleteTable's description reports the table as `DELETING` with its
billing mode, throughput, counts and deletion protection flag, and leaves out
the key schema, attribute definitions, creation time and every index. The
existing tag tests now wait out the few seconds after a tag change in which
DynamoDB answers `LimitExceededException`. Verified against real AWS in
eu-west-2 and us-west-2.

PartiQL reads and local index reads have 144 more tests. A partition key that
cannot be a key, such as `pk = true`, beside closed ranges is read as the whole
table, paging under a `Limit` exactly as `SELECT *` does with the rows removed,
and is refused beside a `BETWEEN` on the sort key. OR branches that each name a
whole key return their rows in partition key order whatever order the branches
are written in, at half a unit for each key, found or not; ANDed pairs of OR
conditions on the sort key read the whole table. An unquoted word as a key, or
nested as a value, in an INSERT literal is refused and nothing is stored, while
`true`, `false` and `null` are values at any depth in either case. `SELECT a, a`
is refused, comparing paths by their last step, as is a path beside its own
prefix. On a KEYS_ONLY global index, an unprojected attribute filtered inside
an OR branch returns the other branch's rows first and refuses the next page.
A Query of a KEYS_ONLY local index refuses a filter on an unprojected attribute
however it is asked; a read that fetches from the base table is billed for
every item it fetches and ends its page on the fetched item that crosses 1 MB,
and a Scan of the index does the same, sees the fetched value when its filter
names one and an absent attribute when it fetches nothing. Verified against
real AWS in eu-west-2 and us-west-2.

The PartiQL refusals that `partiql/grammar` pins by name now have their exact
messages pinned too, in 43 more tests in `error-messages/partiqlGrammar`. An
unquoted word as a key of an INSERT literal is refused with a message that
depends on the word: one keyword per message class, and for any other token
`Tuple keys must be of type String` with its type and its position in the
statement. A bare word as a value, at the top level or nested at any path, is
`Unsupported data type` naming the path, and a bare word alone in a set has a
message of its own. A select list naming an attribute twice is
`Duplicate identifiers in select clause`, comparing paths by their last step,
and a path beside its own prefix reports the two paths that overlap. Columns
in the messages are worked out from the statement as sent. Verified against
real AWS in eu-west-2 and us-west-2.

`createTable/states` has 7 more tests on what DynamoDB answers while a table
changes state. CreateTable of a name whose table is still being deleted is
refused as `Table already exists`. DeleteTable while a throughput change is
being applied is refused with a message naming the update. PutItem, GetItem and
Query on a table that is still being created are refused with the bare
not-found message. After DeleteTable, DescribeTable moves from `DELETING` to not
found and PutItem from accepted to refused, each in one direction only, and no
write is accepted once the table can no longer be described. A table created
with a stream already names it, and DescribeStream reports that stream as
`ENABLING` with no shards until the table is active. A target that never holds
a table in the state being asked about skips the test. Verified against real
AWS in eu-west-2 and us-west-2.

`limits/itemSizeBySurface` has 13 more tests on which routes answer to
UpdateItem's statement limit. An Update inside TransactWriteItems meets it to
the byte, and is refused with a plain `ValidationException` before the
transaction runs, so a Put beside it is not written. The limit applies to each
Update on its own, not to the transaction. AttributeUpdates meets it too: an
ADD whose number cancels the stored one is sized by the 20 bytes given, not the
1-byte zero it leaves. A PartiQL UPDATE does not, on ExecuteStatement,
BatchExecuteStatement or ExecuteTransaction: an unused default of 409,600 bytes
passed as a parameter is accepted, and only the finished item is capped at
409,600, each route refusing in its own form. A default written into the
statement is refused first for the statement's length, which is capped at
8,192 characters, not bytes. Verified against real AWS in eu-west-2 and
us-west-2.

A request that gets no response now gives up after 30 seconds. The client
bounded only the connection, so a target that accepted a request and never
answered held it until the test runner's 180-second hook timeout ended the
file's table setup. The runner ends a hook from outside it, so the setup never
saw an error to record, and every test in the file came out as a plain skip
rather than as no answer. A hung request in that table setup now fails with a
timeout, which the setup records like any other failed observation while
provisioning (see grading criteria version 2 below). The SDK retries it
twice, so a hung call gives up after about 90 seconds, inside the hook's 180.
The long waits in the suite are loops of short status checks, and the slowest
single answer found in the committed results, a CreateTable, took just over 11
seconds.

The job that publishes the board now runs the tooling tests on the regenerated
table, summary and badges before it commits them. Until now a scoring change
that broke the board was published first and only failed CI on the commit that
had already reached main. The weekly region sweep runs the same tests on the
board it rebuilds from region health, and pushes the health record without the
board when they fail.

A test that got no answer now counts as a fail on an emulator, under grading
criteria version 2. It counts against divergence, coverage, correctness and each
region's rate as a wrong answer does, where until now one such test left the
whole run without a letter or figures. Leaving it out of the totals let a target
buy a better letter by not answering, and counting it against coverage alone
priced it as a skip. As a fail, not answering can never score better than
answering wrongly. A run that got no answer to any of its tests is still not
scored. On an emulator, a failed observation while provisioning one test file's
tables no longer leaves the whole run unscored when other files provisioned: the
tests in that file count as no-answers, so as fails, and get the one re-run like
any other. A run where provisioning never succeeded is still not scored. Real
DynamoDB keeps the earlier rule, so a test it gives no answer to counts neither
for nor against it, and a provisioning failure in any file still leaves its run
unscored. The vector index waiters still record no answer when an index is not
ready at their time limit, and on an emulator that is now a fail.

On an emulator, a test that never starts because a `beforeAll` above it failed
or ran out of time now counts as a test that got no answer, so as a fail, and
gets the re-run. Vitest reports such a test as skipped, so it used to count
only against coverage, as if the target had declined the feature. This covers
setup in the test file itself or in a describe block, such as a vector index
waiter that gives up before the tests it serves, and the shared table
provisioning, where a failure that is a real answer from the target now counts
the same way. The reason is `setup-failed`, which pages show as "setup before
the test that failed or ran out of time"; a failed observation during
provisioning keeps the reason it was classified with. Against real DynamoDB
such a test is still a skip. Runs already stored keep their results: their
files record these tests as plain skips, with nothing on the test to mark
them, so they stay skips until the target is measured again.

A test still running when Vitest's own time limit runs out now counts as no
answer, with the reason `test-timeout` ("a test that ran out of time"), on an
emulator and against real DynamoDB alike. It used to count as a wrong answer.
Against real DynamoDB one now leaves the run without figures, as any test it
gives no answer to does. Inside a test, a request the target never answers
still ends this way: the test's 30-second limit runs out no later than the
request's own 30-second timeout.

Every stored run is regraded under version 2. DynamoDB Local, Alternator and
Phoenix-Adapters, which were not scored, now read D, F and F. The Fail column in
the results table includes the tests that got no answer and says how many in
brackets, such as DynamoDB Local's "581 (3 no answer)", so a row's fails divided
by the suite size still give its divergence. The target and run pages list those
tests apart from the wrong answers, with a line saying how the two make up the
fails. The first movement of each target across the change reads "method
changed", because runs measured before it had neither the re-run nor the probe
changes below.

Each emulator job now re-runs the tests that got no answer, once, straight after
the main run. Only those tests run, in batches, and the answers go back into the
run's results. An answer replaces the first result. A test that gets no answer
again stays a fail, and its page gives the second reason with "no answer on both
attempts" beside it. Each batch is cut so that its own time limit stays below
the 20-minute ceiling, since a batch stopped at the ceiling would keep every
test in it on its first result, the ones that answered included. A batch starts
while the step's budget has room to list it and re-run one test, and its run is
limited to what the budget has left if that is less than its own limit. A batch
that fails, or that the budget stops, and any batch that never starts, keeps its
tests on their first result, and the log says so. A group of tests that must run
in order and is too long for a batch of its own is not re-run.
`scripts/rerun-unanswered.mjs` refuses a flag with no value, an unknown flag,
and a budget that isn't a positive number, whether from `--budget-ms` or
`CONFORMANCE_RERUN_BUDGET_MS`. A budget that wasn't a number used to mean no
batch was ever stopped for time.

On an emulator, a capability probe that gets a server fault (a 5xx other than
501, or a response the SDK can't parse) on two attempts, a second apart, now
reads as "not implemented". The pause means a fault the target recovers from
straight away is not read as a decline. A target that crashes on a feature it
hasn't built has that feature skipped and counted against coverage, rather than
a fail for every test in it. A throttle or a timeout at a probe is not a
decline, and probes on real DynamoDB are unchanged. The target and run pages
show how many tests were skipped this way beside coverage, as "skipped because
the target crashed on its probe". TransactGetItems and the multi-attribute index
key error messages now probe before their tests, as the other files do. The
transaction probes send one well-formed request against a table that does not
exist: a Get for TransactGetItems and a ConditionCheck for TransactWriteItems.
They used to send an empty TransactItems, which is malformed input, so an
emulator that implements transactions but crashed on the empty list had its
transaction tests skipped as not implemented. Those tests now run and are
scored. Phoenix-Adapters' stored run was measured before this change, so all 603
of its tests that got no answer count as fails until it is next measured.

The data endpoints go to schema 5 for this change, as the note at the top of
this section explains. `failed` is still wrong answers and `indeterminate` the
tests that got no answer. `correctness` and each region's `rate` are published
again for graded rows, a test with no answer counting as a fail. `metrics.grade`
gains `unanswered`, the rule with its formulas, and `versionEffective`, the date
version 2 took effect, and `movement.methodChange` marks the first movement
across that date. Each row's counts gain `skippedOnFault`, described in the
`counts` block of `/data/index.json`, and each target on the latest endpoint
gains `unanswered`, the tests that got no answer one by one, with each one's
file, operation and reason and whether it got no answer on both attempts, as its
page lists them. The `?` mark on an operation or feature is now kept for a run
that got no answer at all. One where none of the tests got an answer, in a run
answered elsewhere, reads ✗ "no answer" and counts as all wrong.

`vectorSearch/validation` has 18 more tests on the SearchVectors condition
grammar. A filter attribute takes `<>`, `IN`, `BETWEEN`, `OR`, `NOT` and the
two existence checks, and `<>`, `NOT` and `attribute_not_exists` match an item
that lacks the attribute. Numbers on a filter attribute compare as doubles,
while the HASH attribute matches the exact number. A condition is refused past
50 comparisons, an `IN` past 100 values, 300 operators or 4,096 bytes, and for
redundant parentheses, reversed or mixed-type `BETWEEN` bounds, the compared
attribute as its own operand, or `contains`, `size` and `attribute_type`. Two
equalities on one attribute now join the conditions that a missing table or
index answers first.

`streams/atTimestamp` has 8 tests on GetShardIterator with `AT_TIMESTAMP`. The
iterator starts at the first record written at or after the time, at the oldest
record for a time before the stream, and past the end for a time after the
last record. A missing or zero `Timestamp` is refused with one message. A
future one, a `Timestamp` with another iterator type, a `SequenceNumber` beside
it and a string in its place are each refused with their own.

`validation-ordering/createTable` has 16 tests on a provisioned table, with
`BillingMode` sent or left out, that has no throughput and one other fault. An
unknown `StreamViewType` or `SSEType` and the 51st tag are reported ahead of the
missing throughput. `OnDemandThroughput`, an empty index list, an unused
attribute definition and a disabled stream with a view type are reported as the
missing throughput. All three verified against real AWS in eu-west-2 and
us-west-2.

## 2026-11-22 (3.11.0)

UpdateItem now caps the finished item at exactly 409,600 bytes, key included,
like every other write. The 2026-11-21 sweep found all 33 regions that ran the
tests storing the updates the old rule refused, and a re-measurement in eu-west-2 the same day
confirmed it. Until then UpdateItem left the key out of its figure and charged a
fixed cost per clause, so at a short key it refused items below 409,600. The
tests that pinned that rule are gone, and so are the 11 registry rows that
tracked regions moving off it. In their place, the finished-item cap is asserted
at short and long keys, a long key name, a sort key, an untouched attribute and
a list index, and a SET through a nested path must hit the same ceiling as the
plain SET of the same map.

One part of the old rule is still there. UpdateItem refuses a statement whose
SET clauses would write more than 409,600 bytes, counting each target's
attribute name and the value it is given, even when the stored item would stay
small. The key, operand paths, placeholder names and values used only in the
condition are not counted, an alias counts as the name it stands for, and a
value used twice counts twice. Six new tests pin those figures. The existing
tests that show this check runs before the condition are unchanged. The capture
is in `captures/2026-11-21-update-item-size.json`.

SearchVectors gives specific messages for a bad comparator in a
SearchConditionExpression. The HASH element must use `=`, and an INLINE_FILTER
element takes a range operator only on a Number attribute. The two tests that
pinned the old generic message now pin these, which every region that answered
the sweep gave.

ap-east-1, ap-southeast-2, ca-west-1, eu-south-2, eu-west-3, mx-central-1,
us-east-1, us-west-1 and us-west-2 join eu-west-2 on the 32-level
ExpressionAttributeValue and UpdateItem ReturnValues rows, and eu-north-1 joins
it on the two Scan emoji table-name rows. Every region that answered the
2026-11-21 sweep now gives the pinned answer on all four, except me-central-1,
which has been out of the observed set since the 2026-10-31 sweep. It still
gives its recorded answer on three rows. On the ReturnValues row it went back to
reporting both errors, now listing `UPDATED_NEW`, and is recorded on that.

## 2026-11-15 (3.10.0)

ca-central-1 joins eu-west-2 on the five Scan rows. It gave the new wording on
the 2026-11-07 and 2026-11-14 sweeps and on the three runs on 2026-11-13, which
leaves me-central-1 the only region recorded on the old wording. On the
2026-11-14 sweep eu-north-1 stored UpdateItem writes that the statement-sized
rule refuses, which it had not done before. Three runs later that day had it
answering both ways, so the item-size rows stay as they are.

Ten regions join eu-west-2 on the five Scan rows: ap-northeast-1, ap-south-2,
ap-southeast-6, ap-southeast-7, eu-central-2, eu-south-1, eu-south-2, eu-west-1,
us-east-2 and us-west-2. Each gave the new wording on the 2026-11-07 sweep and at
least one sweep before it, and on three runs against every region on 2026-11-13,
which leaves ca-central-1 and me-central-1 on the old wording. ca-central-1 gave
the new wording on the 2026-11-07 sweep and on all three runs, but the old wording
on the two sweeps before, so it keeps its recorded answer until a second sweep
agrees. eu-north-1 gave the old wording on one of the three runs, so it answers
Scan both ways for now and keeps its recorded answer, the new wording. The
BatchGetItem row doesn't change: me-central-1 gave both answers to an empty
RequestItems across the same runs.

eu-west-2 now accepts a 32-level ExpressionAttributeValue in an UpdateItem
condition, so the test that pinned its refusal now pins acceptance, and is
renamed to say so. It asserts the ConditionalCheckFailedException a false
condition gives, the same proof the 31-level test uses. The 2026-11-14 sweep
found 19 regions accepting a value they had refused the week before, and by the
last of three runs that day 23 did. ap-east-1, ap-southeast-2, ca-west-1,
eu-south-2, eu-west-3, mx-central-1, us-east-1, us-west-1 and us-west-2 still
refuse it, and me-central-1, which had accepted it until then, now refuses it
too. The registry records those ten on that side. The same regions moved
together on UpdateItem's ReturnValues error, which now lists
`UPDATED_NEW` where it listed `UPDATE_NEW`. That test accepts both, and its row
now pins the new wording. A stored item is still capped at 32 levels
everywhere, and a 63-level value is still refused.

The wait for an index added by UpdateTable to become ACTIVE is now 2 minutes on
any emulator, down from 40. Real DynamoDB keeps 40 minutes. The slowest passing
index test on any emulator in the published results takes about 31 seconds,
against about 25 minutes on real DynamoDB, so the shorter wait only shortens
runs where an index never completes. An expired wait is recorded as no answer
either way, never as a failure, so no score can change.

PartiQL reads whose OR branches stay in one partition now have paging and
capacity tests. Under `Limit`, a set of sort keys ends on its last key, a
missing last key keeps the token for one empty half-unit page, and a branch the
read hasn't reached holds the token. Each shape pinned page by page gave the
same pages on every walk in eu-west-2 and us-east-1 between 2026-11-03 and
2026-11-05. Page endings that DynamoDB answers at random, such as a page ending
inside an open range, are checked only for the keys they return. Each branch
costs a unit under `ConsistentRead` even when it finds nothing, a sort-key `IN`
costs and pages exactly as the equivalent OR does, and a partition key that
can't be a key reads the whole table, so beside sort-key ranges it costs what
that read does: 2.0, or 4.0 consistent, on the small on-demand table the test
uses.

Items tied on an index key come back in a fixed order that isn't the table's
sort-key order, and descending is its exact reverse. The order was the same in
nine fresh tables across two regions and two AWS accounts, whatever order the
items were written in, so Query on an LSI and a GSI, and PartiQL on an LSI,
now pin it.

The PartiQL refusals these reads run into are pinned word for word: a negated
sort key inside an OR filter, a partition key given the wrong type or a
boolean, ORDER BY over branches that each name the partition key, a KEYS_ONLY
index asked to filter on an attribute it doesn't project, and ExecuteStatement
`Limit` values of 0, -1 and a string. What DynamoDB accepts is pinned beside
them: ORDER BY on an OR in one partition, the same key written twice, and
`Limit` values past 2^31, past 2^64 and written with an exponent or a fraction.

An attribute name starting with an underscore is a syntax error in every
expression type unless it goes through `ExpressionAttributeNames`, including
key conditions. An UpdateItem that creates its item returns no `Attributes`
under `ALL_OLD` or `UPDATED_OLD`.

Deep PutItem, UpdateItem and DeleteItem requests, read by the older validation
layer, now have their joined errors pinned: every bad member, in each
operation's own order, under the `N validation errors detected` envelope even
when only one member is wrong.

A table name's length is counted in UTF-16 units on deep writes and on
CreateTable, DescribeTable, DeleteTable and UpdateTable, and in characters on
shallow item operations, ListTables' start name and index names. So two emoji
are long enough for CreateTable and too short for PutItem. Deep writes also
check the name in two stages: a missing or empty name is listed among the
member errors, while length and pattern errors only show when nothing else is
wrong.

Fourteen new rows in `registry/splits.json` record where me-central-1, and
eu-north-1 on Scan, gave the older validation layer's answer to the shallow
table-name and leading-underscore cases on 2026-11-05. The other regions agree
with eu-west-2. The answers from all 33 regions on 2026-11-05 are in
`captures/2026-11-05-shallow-validation-rollout.json`. On three later runs on
2026-11-13, me-central-1 gave eu-west-2's answer to the twelve cases that aren't
Scan (once cut short, on UpdateItem) and eu-north-1 gave it on Scan, so the rows
keep the 2026-11-05 answers until a sweep has run the tests. Those runs are in
`captures/2026-11-13-shallow-validation-follow-up.json`.

Four more PartiQL index-qualifier answers are pinned. An unknown index read with
`ConsistentRead` is reported as an unknown index, not as a consistent read on a
GSI. Selecting an attribute a GSI doesn't project is refused on an unkeyed scan
as well as on a keyed read. With two such attributes the refusal lists them in
the same order whichever way round the statement names them, and that order
isn't alphabetical, so the test pins the list for one pair. A
BatchExecuteStatement SELECT on a composite table that gives the partition key
but not the sort key is refused like any other member without the full primary
key. All four gave the same answers on three runs each in eu-west-2 and
us-east-1 on 2026-11-14.

Renaming or removing a released test, or changing a region's recorded answer,
no longer fails the checks on its own pull request. The committed results are
now checked against the suite and registry as they stood at the release they
were measured at, as the rest of the published board already was, rather than
against main. The change reaches the board at the next release, when every
target is re-run. A board is now refused if real DynamoDB's own run, in its own
region, fails a test or passes one on a split row with an answer recorded for a
different region.

A project's own row on the board now names its configuration beside the
project, as the README table already did, so ExtendDB's row reads "ExtendDB ·
PostgreSQL" before its other builds are opened. The ways to run a target gain
one more, `OS package`, for an operating system package: a .deb or .rpm, or an
apt or dnf repository.

AWS Emulator joins the board, suggested by [@exoego](https://github.com/exoego)
in [#304](https://github.com/paritysuite/dynamodb-conformance/issues/304). It is
AWS's own multi-service emulator, written in Rust, with DynamoDB and DynamoDB
Streams among the services it serves. It installs from a Linux package, or on
other systems runs in Docker from an image built with the Dockerfile in its user
guide. It serves HTTPS and checks SigV4 signatures by default, with a
certificate and key it generates on each start, and it is measured that way.

Alternator joins the board. It is ScyllaDB's DynamoDB-compatible API, built
into the database node itself rather than run as a separate emulator, with
global secondary indexes on materialised views and Streams on change data
capture. It runs from the official ScyllaDB container image, and its version
column shows the ScyllaDB release the node reports.

ExtendDB's MongoDB backend joins the run as a third build of the same release,
beside PostgreSQL and SQLite. It runs against a single-node MongoDB 7.0 replica
set and is held to the same TLS, SigV4 and IAM posture as the other two, so the
storage engine is again the only thing that differs between them. ExtendDB's
PostgreSQL row now lists its official Docker image beside the source.

A target whose run is not scored now publishes as one everywhere. Its badge
reads `not scored` in grey rather than going missing, and its row in the results
table reads `not scored` where the letter would be. Neither the table nor the
board gives it a region count, because a cohort is only ever read off a scored
headline, and its page says no region has a figure rather than naming a
headline region. It still sits below every lettered row. The rule itself
doesn't change: a run that gets no answer to any one test is not scored.

Phoenix-Adapters joins the board. It is an Apache project serving the DynamoDB
API as a REST layer over Apache Phoenix on HBase, so the row measures an adapter
over an external store rather than a self-contained emulator. There is no
release yet, so it is built from `main` with the project's own Docker setup and
the row records the commit it ran.

`npm run suite:manifest` no longer writes into `results/`. It lists the suite by
running it against an endpoint nothing answers, and that run wrote its own
"provisioning never completed" file beside the results of whichever target the
shell named. With `CONFORMANCE_TARGET` exported, that target then showed as not
scored until the file was deleted, and with nothing set it replaced the one a
real local run had left. The listing run now keeps everything in a temporary
directory and ignores the caller's target, results directory, endpoint and AWS
settings
([#342](https://github.com/paritysuite/dynamodb-conformance/issues/342)).

Five index tests now have a timeout longer than the waits inside them, which
corrects an earlier note in this section: in these five an expired wait could
still end as a failure. Two vector index tests could wait up to 20 seconds
longer than their timeouts allowed, and three GSI validation tests waited up to
2 minutes for a new table inside the 30-second default. The test runner ended
them first, so a slow target got a failure where it should have got no answer.
No published result came near the old limits, so no verdict changes.

Floci's row no longer lists Scoop. Its link pointed at a repository that doesn't
exist, and Floci's own install instructions don't mention Scoop.

Every target now names its licence. Each target's page shows it in How to run
it, next to what the target needs, and each project's entry in the emulator
directory shows it under What you need. In both places it is the licence's name,
linked to its text or to the vendor's terms. Where a licence has an SPDX
identifier, that identifier is the name shown. Builds of one project show the
project's licence. Where the thing the suite runs is licensed differently from
its source repository, the licence shown is the one for what is run. Each target
in `/data/latest.json` carries the same fact as `licence`, with `name`, `url`
and, where one exists, `spdx`. The one licence remark that sat in a target's
run note has moved into the field, so no target carries a line about its
licence that the others do not.

LocalStack's name in the results table, and the project links on its pages,
now point at localstack.cloud rather than its GitHub repository, which is
archived.

A test expecting an error now says so plainly when the request was accepted:
`expected ValidationException, but the request was accepted`, where it used to
read `expected AssertionError: expected "should have thrown" ... to be an
instance of DynamoDBServiceException`. The verdict is the same, a failure. What
does change is a request that got no answer while a test was waiting for an
error. A throttle that outlasted the SDK's retries, a transport fault or a 5xx
other than 501 (not implemented, which stays a real failure) used to be judged
as the wrong error and recorded as a failure. It is now recorded as no answer,
the same as anywhere else in the suite, so a run that meets one is not scored
rather than carrying a failure for it. A test that expects one of those errors
on purpose still passes when it gets it. This covers tests that use
`expectDynamoError`. Tests that catch the error by hand are unchanged for now.

The sweep's confirmation re-runs now run the test they are meant to repeat
([#332](https://github.com/paritysuite/dynamodb-conformance/issues/332)). On
the 2026-10-31, 2026-11-07 and 2026-11-14 sweeps every confirmation re-run
selected no test, so all 16 split candidates were discarded as not reproduced.
A candidate that cannot be re-run is now reported on a `confirmation-error`
issue rather than discarded.

The six TransactWriteItems and TransactGetItems tests on malformed numbers and
duplicate set members now pin eu-west-2's answer, from the current validation
layer, where they accepted either layer's. us-east-1, eu-west-1 and us-west-2,
which gave the older layer's answer in October, have moved. On 2026-11-13 every
region that answered gave the current layer's answer to all of them except
ap-south-1 and me-central-1, and a run of the six tests on 2026-11-14 found
ap-south-1 on the current layer as well. Six new rows in `registry/splits.json`
record me-central-1 on the older layer, which reads 1e2147483647 as an underflow
and prints set members as sent. An engine that answers these six in the older
layer now fails them, and is credited only against me-central-1. me-central-1
has missed the sweeps since 2026-10-17 and is not among the regions the board
scores against, so for now such an engine fails them everywhere the board shows.
The answers are in `captures/2026-11-14-transaction-value-layers.json`.

A not-scored row now says why it is not scored, where it used to print its
sentences with a dash in place of each figure. Its row on the board and its
directory entry say how many of its tests got no answer, or that the whole run
did. Its page and the text corpus say the same, and add the reason the suite
recorded for each kind (a transport failure or 5xx, a table that never became
active, and so on) and what the answered tests did. A row that implements none
of the suite says that instead. The page lists the tests that got no answer by
operation, each with its reason, and no longer lists them among the failures as
divergences they never were. The counts above the lists, and the row's counts
in the data endpoints, are read from the same results as the lists, so the failed
count is the number of failures listed. The methodology gains a section stating
the rule.

The rest of the row reads the same way. A run that got no answer at all lists
every operation and feature as not scored, with no pass or fail counts beneath
them and no findings, where it used to show figures tallied from tests the run
never answered. A feature holding some tests that got no answer reads as not
scored too, as an operation holding one already did, rather than wearing a
support state read from the rest. The data endpoints add `indeterminate` to each
row's counts, tiers, operation areas and features, so the counts add up to the
total on a row that is not scored as on any other; give an area or feature where
nothing was observed the state `unanswered` rather than `unsupported`; and
withhold `correctness`, and each region's pass rate, wherever the other two
figures are withheld. Movement says when a target loses its score or gets one,
as `not scored` and `scored`, instead of reading `unchanged` on both runs.

## 2026-11-02 (3.9.0)

Query's XOR ConditionalOperator beside an unknown Select is now pinned to the
older enum wording, `Value 'XOR' at 'conditionalOperator' ... [AND, OR]`.
eu-west-2 and us-east-1 gave the bare `[ALL, OR]` form when the test was written
on 2026-10-09, and the weekly run on 2026-11-01 went red when eu-west-2 had moved.
Twenty requests to each region on 2026-11-02 all gave the older wording.

## 2026-10-27 (3.8.0)

Releases are now cut every Sunday. When there are notes waiting, the weekly
run cuts a release before measuring, so a change merged during the week is on
the board by the following Sunday rather than whenever a release is next cut
by hand. A week with no notes is measured against the latest release, as
before. Either way there is still one run against real DynamoDB a week.

eu-south-2 joins eu-west-2 on the fourteen UpdateItem size, validation-ordering
and nesting-depth rows, which leaves me-central-1 the only region on the other
side of them. us-east-1 joins it on the five Scan rows, leaving 12 regions on the
old wording. Both gave the new answer on all three runs on 2026-10-22, and the
2026-10-24 sweep agreed. That sweep also found five more regions on the new Scan
wording and eu-north-1 back on the old one, which no separate run has confirmed,
so those regions keep their recorded answers.

The S3 ImportTable test now waits up to ten minutes for the import to finish,
and an import still running at that point is recorded as indeterminate rather
than as a failure. Real imports have slowed from under two minutes in September
to past four, and on 2026-10-25 one ran past the old 270-second ceiling, so
DynamoDB itself was scored as failing its own test.

## 2026-10-22 (3.7.0)

The suite grows from 1,266 tests to 1,678, so every target's figures move. The
new tests come from captures against real DynamoDB, most of them taken in
October, and mostly cover rejection paths and the order errors are reported
in, where a wrong answer used to score as a pass.

- **PartiQL grammar and functions.** Number literals with an exponent or no
  leading digit, comments, `ORDER BY DESC`, table aliases, unfinished statements
  and tokens left over after one, functions in `WHERE` and `SET`, `set_add` and
  `set_delete`, the `FROM`-first form of `UPDATE`, and what each write returns.
- **Numbers.** Exponents outside the range, including zero, on attribute values,
  expression values and every key path, and in PartiQL parameters, along with
  which error wins when a parameter is both nested too deep and not a valid
  number.
- **Query key conditions.** Operand types for `begins_with`, the ordering
  operators and `BETWEEN`, condition counts, and which problem is reported when a
  key condition has more than one.
- **Multi-attribute GSI keys.** A GSI with one HASH and four RANGE attributes,
  queried and refused, and PartiQL refusing to read one while the base table and
  other indexes keep working. These sit in Tier 2, since the feature is new.
- **Batch and transaction validation.** The enums, table-name member paths,
  empty and malformed conditions and unused values that were only tested on
  single-item operations, `ClientRequestToken` length, and a validation-ordering
  file for transactions.
- **Deep requests.** Which error wins when a value nested 40, 63 or 100 levels
  sits beside another problem, and the order `TransactWriteItems` checks its
  actions in.
- **The two validation layers.** How malformed numbers and duplicate set members
  are worded on each operation, and which are checked before a transaction runs.
- **Sizes and billing.** Exact expression-size messages, an `UpdateItem` ceiling
  test per clause kind, and vector billing: a vector attribute is charged 4 bytes
  per dimension on a write and, since some time between 9 and 22 October, on a
  read too, while the 400KB limit still counts its numbers.

DynamoDB is still rolling out its newer request validation, so some regions
answer these requests differently, and eu-west-2 gave two answers to one of
them on the same day. Where that happens a test accepts the two answers seen and
names the regions on each side. Those tests are
listed on [#243](https://github.com/paritysuite/dynamodb-conformance/issues/243)
to be pinned once the regions settle.

Twenty existing tests were tightened along the way: nineteen in the batch and
transaction work, mostly exact strings where a phrase or pattern was checked,
and the `1E-130` precision test, which now compares the stored value rather than
accepting anything that came back
([#276](https://github.com/paritysuite/dynamodb-conformance/issues/276)). The
`UpdateItem` size notes also stop counting the regions that size an update like
any other write, a count that had gone stale, and point at their registry rows
instead ([#244](https://github.com/paritysuite/dynamodb-conformance/issues/244)).

The board, each target's page and the results table now say when a target's
letter would not hold in every region. Scored against a region that answers some
tests differently, a target can earn a lower letter than the one its row
publishes, and the row now names those regions and that letter, for example "B
against eu-south-2 and me-central-1, where real DynamoDB answers some tests
differently". The grading criteria do not change and no letter moves, so the
grading version stays at 1. A note can come and go between runs as regions
converge and diverge, with no change in the target
([#271](https://github.com/paritysuite/dynamodb-conformance/issues/271)).

A BatchExecuteStatement test described `ReturnValuesOnConditionCheckFailure` as
inert on a batch member, the opposite of what DynamoDB does, and its only check
could not tell a target that ignores the option from one that honours it.
DynamoDB returns the existing item with `ALL_OLD`, on the failed member's
`Error`, and none with `NONE` or the option absent. The three tests now check
that item exactly, so a target that ignores the option, or returns the item
whatever the setting, now fails one or more of them. The TransactWriteItems test
beside them checks the item on the cancellation reason exactly too, where it
checked only that one was there. The batch tests keep their names, which still
hold for the member itself, because a rename needs every committed results file
re-run.

Fifteen regions move to the new wording on the five Scan rows. af-south-1,
ap-east-1, ap-northeast-3, ap-south-1, ap-southeast-1 to ap-southeast-5,
ca-west-1, eu-north-1, eu-west-3, il-central-1, mx-central-1 and sa-east-1
joined eu-west-2 by the 2026-10-17 sweep, which leaves 13 regions on the old
wording, and an engine that gives it is now credited in those 13 alone. Three
runs against all 33 regions on 2026-10-22 agreed with the sweep on every move;
where they disagreed, a region keeps its recorded answer. That holds back
us-east-1, which gave the new Scan wording on all three runs, and us-east-2 and
eu-south-2, which gave the pinned answer on the other fourteen rows. me-central-1
gave both answers to BatchGetItem's empty RequestItems across the runs and keeps
the one its row records.

## 2026-10-09 (3.6.1)

3.6.0 was cut but never published. eu-west-2 changed how it validates
TransactWriteItems while the 3.6.0 measurement was running, so five tests failed
against DynamoDB itself and no board was produced. This release carries the fix,
and the changes listed under 3.6.0 are first measured here.

eu-north-1 and ap-northeast-2 made the change first, and eu-west-2 followed on
2026-10-08, between two runs on main 30 minutes apart. The three now check a
transaction's request before running it. An empty TransactItems gets the
validation framework's generic constraint message. A 32-level value in the
request is refused with a top-level ValidationException, where the transaction
used to cancel on it or go on to evaluate the condition. A transacted Update that
UpdateItem's statement-sized rule refuses is refused the same way, where it used
to be stored. The other 30 regions still answer as before.

The five tests accept either answer, exactly, until the regions settle. No engine
loses a test over it, and on the 3.5.0 board's results the engines that already
refuse a 32-level value up front pass tests they used to fail: three for
LocalStack, and one each for DynamoDB Local, ExtendDB and ExtendDB (SQLite). The
tests keep their names, which describe what the 30 regions do, until one answer
is pinned, because a rename needs every committed results file re-run.

The board and the results table now sort by grade, best first, and rows sharing
a grade by the effective figure the letter is read from. They used to sort on
divergence alone, and coverage lowers a letter without moving a row, so a target
diverging slightly less over much less of the suite could sit above a
better-graded one. No grade or figure changes.

## 2026-10-08 (3.6.0)

BatchWriteItem's empty-RequestItems test now accepts either of the two messages
DynamoDB gives, so an engine giving either one passes it. eu-west-2 has moved
between the validation framework's generic constraint message and the older
required-parameter sentence three times since early September, and the
scheduled run failed whenever it landed on the side the test did not pin. Its
registry row is retired until eu-west-2 settles, because a row holds one answer
per region.

Fourteen rows move together. ap-south-2, ap-southeast-6, ap-southeast-7,
ca-central-1, eu-central-2, eu-south-1, eu-west-1 and us-east-2 joined eu-west-2
by the 2026-10-03 sweep on how they report two validation errors, on checking
the depth of an UpdateItem ExpressionAttributeValue, and on sizing an UpdateItem
by what the statement writes. ap-northeast-1 joined them on all three, which
brings it into the eleven item-size rows. That leaves eu-south-2 and
me-central-1 the only regions on the old side of the fourteen, and an engine on
that side is now credited in those two alone. ap-east-2 moves to the new Scan
wording. Three runs against all 33 regions on 2026-10-07 agreed with the sweep
on every move; where they disagreed, a region keeps its recorded answer.

TransactGetItems' empty-list test accepts either exact message the same way.
eu-north-1 has moved to the validation framework's generic wording, and eu-west-2
has given both. The over-100 TransactGetItems and TransactWriteItems tests now
accept either cohort's wording, as the BatchWriteItem over-25 test already does.

Per-region scoring and the weekly sweep now read a passing split test by the
answer it recorded, when that answer is one its registry row holds. A pass used
to count as eu-west-2's answer in every region, which stops being true once a
test accepts more than one answer. Had the BatchWriteItem row stayed, an engine
giving the older sentence would have been credited in the five regions that do
not give it and failed in the 28 that do. With both rows retired, the change
moves no score.

## 2026-09-29 (3.5.0)

Five Scan error messages are now regional splits. The validation-framework
rollout reached Scan's parameter checks in September, and eu-west-2,
eu-central-1, us-west-1 and ap-northeast-2 now word the errors for `Segment` >=
`TotalSegments`, a `Limit` of 0, a negative `Segment`, a mismatched
`ExclusiveStartKey` and `SPECIFIC_ATTRIBUTES` without a projection differently
from the other 29 regions. Four passes across all 33 regions agreed. The
assertions follow eu-west-2, the pinned region, onto the new wording, and an
engine giving the old wording is credited in the regions that still use it. The
negative `Segment` message had no exact-wording test, so it gains one, taking
the suite to 1252 tests.

The negative `Segment` ordering test now accepts either wording, since it only
checks which validation fires. The capture harness gains the matching Scan
probes and a `--table-prefix` option for taking them locally.

The nesting-depth row moves af-south-1, ap-southeast-3, ap-southeast-4,
ap-southeast-5 and il-central-1 to the strict side, leaving 22 regions strict
and 11 lax. ap-northeast-1 answers both ways and stays lax for now.

UpdateItem's item size is now a regional split, across eleven tests.
Twenty-two regions, eu-west-2 among them, size an update by what the statement
writes, as the suite already pinned, while ten cap the finished item at 409,600
like any other write. Engines that apply the plain cap are credited in those ten.

Fourteen cases from [@exoego](https://github.com/exoego) for the 4096-byte
expression cap and the 32-level nesting cap on the batch and transact write
surfaces, captured against eu-west-2 and us-east-1.

- **Expression size in a transaction.** A `TransactWriteItems` member's
  `ConditionExpression` or `UpdateExpression` over 4096 bytes is a top-level
  `ValidationException`, not a cancellation, for all four member types and
  even when an earlier member is fine.
- **Nesting depth on batch and transact writes.** A Put item nested beyond the
  32-level cap is refused up front by `BatchWriteItem` and
  `TransactWriteItems`. UpdateItem checks the depth of an
  `ExpressionAttributeValues` entry in most regions, but `TransactWriteItems`
  does not check it for any action in any region. An Update that writes a too
  deep value into the item still cancels with a `ValidationError` reason on the
  stored-item cap.

## 2026-09-20 (3.4.0)

Kumo joins the board, suggested by [@exoego](https://github.com/exoego). It is a
Go emulator covering 82 AWS services, of which DynamoDB is one, and it runs from
a container image or a single binary with nothing else to install.

The board's separate support and capability pages are now one emulator
directory, with each project's feature and operation support in a single
entry.

## 2026-09-03 (3.3.0)

Thirteen captures against eu-west-2 turned into coverage, and the suite grew
from 1056 tests to 1251. All of it was ground truth nothing asserted, so an
engine could discard a PartiQL index qualifier or store an item AWS would
refuse and still score a clean pass.

- **PartiQL index qualifier.** What a qualified `SELECT` returns, when an
  unprojected attribute is rejected and when it is served from the base table,
  how the reach-back is charged, that a qualified write is rejected, and the
  exact wording of each rejection.
- **PartiQL comparison on non-scalar types.** Equality and inequality on every
  set, map and list, each checked against the same predicate written as a
  `ConditionExpression`.
- **`BatchExecuteStatement` member fields.** Per-member `ConsistentRead`, the
  primary-key requirement, and which failures echo `TableName`.
- **The 400KB gate, to the byte.** 409,600 accepted and 409,601 refused across
  seven write surfaces. `UpdateItem` is the outlier: it charges what the
  statement writes plus a fixed cost per clause, so the key and every untouched
  attribute stay out of the figure.
- **A number's byte cost.** Twenty-three literals, each measured by an accept
  and a refusal either side of the gate. The rule the developer guide documents
  is wrong in two ways, and both have a case.
- **Reads are sized before the filter.** `Scan`, `Query` and PartiQL all charge
  before the `WHERE` clause and the projection, so discarding rows saves
  nothing.
- **Vector write capacity.** `VectorWriteRequestBytes` pinned term by term,
  charged on the change to the index's own stored view like a GSI.
  `VectorSearchRequestBytes` stays shape-only: five identical searches against
  an unchanged index reported 14214, 13903, 14214, 14214 and 14518.
- **Vector index creation has two phases.** Resource allocation, where the table
  sits in `UPDATING`, `Backfilling` reads false and a cancel is refused, then
  backfilling, which takes one. The one-online-index limit binds the table
  rather than the call.

Two fixes came with it. A local run against real DynamoDB takes its own table
namespace, so it can no longer delete a CI run's tables. And a
`TransactWriteItems` control, plus the whole PartiQL validation-ordering file,
were feeding an unsupported fault into an assertion about wording and scoring a
declared gap as a disagreement; both now skip.

`BatchWriteItem` with an empty `RequestItems` map is now a recorded regional
split. eu-north-1 answers the validation framework's generic constraint message
where the other 32 answering regions answer the bespoke required-parameter
sentence. A capture on 2026-08-17 found every answering region on the bespoke
wording, which dates the crossing to that week rather than guessing at it.

The over-25-requests assertion beside it spans both cohorts instead of becoming
a second row. Neither wording is byte-stable: the table name carries a per-run
suffix, the old cohort echoes all 26 requests back, and seven regions echo them
as a JVM object identity rather than expanded fields. A row records one verbatim
answer per region and there is nothing verbatim here to record, so the anchored
pattern grew a second branch instead. It still refuses a wrong limit and a wrong
table, and it matches every one of the 33 answering regions.

The capture harness can take that evidence without creating tables. `--probes`
selects named probes and `--no-tables` skips the fixtures, which is all these
three need: DynamoDB refuses each of them before it looks at a table, so the
answers do not depend on one existing, and read-only credentials are enough. The
2026-08-17 capture was taken with a scoped script that was never committed; this
is the committed way to reproduce it.

## 2026-08-21 (3.2.1)

AWS corrected the vector index readiness documentation, prompted by [a write-up
of the earlier guidance][vector-docs] that drew on the suite's measurements. The
ACTIVE-plus-backfilling state the old advice was built around, and which no
index ever occupies, is gone from the three pages that described it. The wait
now reads "Backfilling is not true" rather than "is false", so a check written
literally from it fires on both creation paths instead of neither. The tutorial
no longer says a search during backfill can return incomplete results. Two
things the suite had measured but nobody had written down are documented as
well: that DescribeTable reporting ACTIVE leads the dedicated search endpoint,
and that the readiness check depending on neither status field is a real search
in a retry loop.

[vector-docs]: https://martinhicks.dev/articles/dynamodb-vector-search-docs-get-wrong

That contract is now pinned rather than described. The UpdateTable walk asserts
that Backfilling true is only ever reported alongside CREATING, that an ACTIVE
index reports no Backfilling field at all, and that the base table goes ACTIVE
while the index is still building, which is what makes a table waiter the wrong
gate for a search. The first search that succeeds has to carry every seeded
item, since the backfill window answers with an error rather than a partial
view. On the CreateTable path a new test runs the documented check the way an
application would, and every rejection before the first served response has to
be the retryable ValidationException rather than a not-found.

The suite's own search wait now absorbs those two rejections and rethrows every
other answer, so a fixture waiting on an index that is ACTIVE but not yet served
no longer fails on the lag it was waiting out. Two files asserting exact
rejection messages wait for a served search rather than for ACTIVE: "does not
have the specified index" is also what a freshly ACTIVE index says, and it would
otherwise stand in for whichever message the case asked for.

The tutorial's other new claim, that a table cannot be deleted while a vector
index is being created, has a test of its own. Only the UpdateTable path can ask
it. Across three runs an index created with its table reached ACTIVE in the same
250ms poll as the table, so the table is never ACTIVE with the index still
building there, and a DeleteTable during creation is refused for the table's own
status rather than with the documented index wording. Adding an index to a live
table opens that window about thirty seconds in. The test cancels the index
afterwards instead of waiting out the backfill, which a still-creating vector
index turns out to accept the way a backfilling GSI does, so it costs a minute
rather than seventeen.

A release now dispatches its measurement as the results bot rather than with
the workflow's own token. GitHub raises no `workflow_run` event when a run
started by `GITHUB_TOKEN` finishes, so 3.2.0 measured green for three hours and
its board only landed once the results table was dispatched by hand.

## 2026-08-18 (3.2.0)

The board now measures the most recent release tag rather than `main`. Merging
a test still runs it against real AWS, which is what validates it, but the
published figures no longer move until a release moves them, so a dated
changelog entry always sits behind a change in the denominator. Expect the
figures to shift on this release: the board is switching from measuring `main`
to measuring a tag, and those are different trees today.

Every board now says what produced it. `results/summary.json` carries a `suite`
block naming the ref measured, its commit, the suite version at that ref, the
region it ran against and when. It is additive, so `schemaVersion` stays at 1.
The same block reaches `/data/latest.json`, `/data/index.json` and
`/data/runs.json`, where each historical run carries its own copy, so a
denominator that moved between two runs can be attributed to the release that
moved it. Branch on `kind`: only `tag` is a released board.

A board is graded against the suite manifest and split registry as they stood
at the ref it measured. Region health is the exception and is read live, so a
region dropped since the tag still counts against today's cohorts. That is the
one input allowed to move under a board without a new measurement, and the
board carries a health date beside its measurement date to say so.

Releases are cut by one workflow dispatch: it bumps the version, dates this
section, installs against the bumped tree, tags, and opens a draft release,
then starts the measurement. The draft publishes itself when the board carrying
that version lands, which takes about three hours.

eu-west-2 has crossed to the validation framework's generic constraint message
for `BatchGetItem` with an empty `RequestItems` map, so the split row recording
that behaviour is re-characterised against a 34-region capture taken on
2026-08-17. Eleven of the thirty-three regions that answer now return the
generic message; twenty-two still return the bespoke required-parameter
sentence, and me-central-1 joins the row.

The matching validation-ordering row is retired. Both wordings refuse an empty
`RequestItems` before the map is read, which is all that tier asserts, so the
assertion now matches the parameter name case-insensitively and spans both. The
`BatchWriteItem` case beside it, which no region has moved yet, is written the
same way.

A probe absent from the baseline is no longer reported as drift. Adding a probe
to the capture script leaves every older baseline without it, and a scheduled
red then named the new probe as the thing that had moved.

The weekly cross-region capture now includes eu-west-2, so the drift lens reads
its baseline and the candidate regions from one capture taken at one moment
rather than comparing today's candidates against an older baseline file. A
scheduled red also keeps the eu-west-2 capture its drift verdict was read from,
which was previously discarded with the runner.

## 2026-08-15 (3.1.0)

ExtendDB's SQLite backend joins the run, built from the same release as the
PostgreSQL one and held to the same TLS, SigV4 and IAM posture, so the storage
engine is the only thing that differs between them.

A project's other builds now sit behind a disclosure on its row. Every build is
measured in full and has a row of its own with its own figures; the disclosure
starts closed only when every build under it reads the same grade, divergence
and coverage as the row above, and only when each of them was measured in that
run: a carried row on either side opens it, and so does a run the suite declined
to score. It is read from each run, so a build can start closed on one and open
on the next. The README table has no disclosure to offer, so it lists every
build outright.

Every target in the data endpoints gains two fields. `collapsedIntoProject` is
true when the board starts that build's row closed. `standsForProject` says
which row the board treats as a project's own, which `isVariant` cannot answer:
on a run where a project's reference build recorded nothing, a build is promoted
to stand for it and every row of that project reads `isVariant: true`. Both are
additive, so `schemaVersion` is unchanged, and `/data/index.json` gains a
`projects` block documenting them.

`/data/index.json` also gains a `schema` block saying what the version number
entitles a consumer to: a field you already read will not change type or meaning
while `schemaVersion` stays put, and new fields can appear at any version. The
grading criteria are named there as a separate axis, since a change to the bands
changes what a letter means without the schema moving.

The `coverage` description said a partial run was carried forward on its last
clean measurement. It is not: the row stays in the run, publishes null for both
figures and reads `carried: false`, because the target did report. Carrying
forward is what happens to the baseline's unobserved lanes. Corrected, along
with Dynoxide's build label, which now names its storage (`native SQLite`) like
every other build in the registry rather than its compile target.

## 2026-08-12 (3.0.0)

**Read this first if you consume the JSON.** The data endpoints go from schema 2
to schema 4 in one step. Schema 3 was never published on its own, so everything
on 2 crosses both steps at once. Schema 3 breaks in four ways:

- `movement.state` values changed from `up`/`down` to `improved`/`regressed`.
  **This is the one that fails silently:** the old names still parse, and now
  mean the opposite direction.
- `movement.delta` keeps its shape but is computed from divergence rather than
  correctness, so the sign of a delta means the opposite of what it did.
- A tier no longer carries `pct` and `value`. It carries `divergence`,
  `coverage` and `correctness`, each with a `pct` and a `value` of its own.
- The whole-suite correctness percentage is `correctness`, not `total`. `total`
  also names the raw test count inside `counts`, so the same word meant a count
  in one place and a percentage in another.

Schema 4 is additive on top: each target carries its grade and the full criteria
in `metrics.grade`, every envelope gains `baseline.observation` (how much of the
suite the live-AWS row stands on, which passes reported, and what is carried),
`latest.json` and `runs.json` gain `divergence`, `project`, `configuration` and
`isVariant`, `results/summary.json` gains `regionFailures`, and `/data/index.json`
lists the split registry.

### A score is two figures, never one

Divergence is the share of the whole suite a target answers differently from real
DynamoDB. Coverage is the share it implements at all. They are reported apart and
never summed, because a declined operation is discoverable in minutes and a wrong
one in production. No target was re-run for the change and no pass, fail or skip
moved: what changed is how the same counts are expressed.

Everything else that was a percentage followed the headline down - tier figures,
the per-region drilldown, the per-operation table, and the colour bands, which
inverted with them. A target's history is two plots rather than one, because
divergence falls when a target stops attempting something it used to get wrong,
so a divergence line alone can render a withdrawal as an improvement.

### Every target wears a letter

Divergence sets it - A under 5%, B under 15%, C under 25%, D under 35%, F beyond
- and coverage can only lower it, never raise it: a third of whatever a target
leaves unimplemented is added to its divergence before the bands are read. A+ is
exactly zero divergence at full coverage. A row says when coverage is holding its
letter down, so a capped row is not mistaken for one with room above it. Real
DynamoDB reads `baseline` rather than a letter, because grading the yardstick
against itself would seat it in a band an engine had to earn its way into.

These are grading criteria version 1, dated in the
[methodology](https://paritysuite.org/methodology#grading), which carries the
derivation. Where a threshold sits is a hand-picked input to a published letter,
and moving one regrades targets whose results never changed, so any change to a
band, the coverage weight or the A+ gate bumps the version.

### The suite grows from 998 tests to 1054

**Vector search (#125).** 42 tests over the deterministic surface DynamoDB
shipped in August 2026: the index lifecycle on both creation paths, request
validation on each plane, rejection wording, write-path validation, search on a
fixture where the nearest neighbour is unambiguous, the two new capacity shapes,
and PartiQL's inability to reach a vector index. Every pinned value was
characterised against real DynamoDB in eu-west-2 before it was asserted. Two
findings worth naming: searching during a backfill is an error, which settles
which side of a contradiction in AWS's own documentation is right - three
developer-guide pages say the call fails, the tutorial page says results can be
incomplete - and an overwrite leaving the stored vector unchanged reports no
vector write capacity at all, because index replication is delta-based. Both
sides are captured in `captures/2026-08-12-vector-backfill-docs.json`. No
emulator implements the family yet, so every target skips it and every coverage
figure drops with this release while divergence is untouched. Sending the new
operations needs `@aws-sdk/client-dynamodb` 3.1103.0 or later.

**Index write costs (#124).** 14 tests. The suite's only per-index capacity
assertion was on a Query, so the write side - the half you get billed extra for -
went unmeasured. A sub-1KB write costs one unit for the table and one for each
index it lands in, and LSI units fold into the total exactly as GSI units do.
Moving an item to a new GSI key costs two on that index, a delete and an insert;
touching a projected attribute costs one; touching a non-projected attribute
costs nothing, and the response carries no arm for that index rather than a zero.
An overwrite that leaves the item unchanged reports no index cost whatsoever.

**The index exclusions create no indexed table (#116).** `!gsi and !lsi` used to
select the right tests and then build the tables anyway, so an engine with no
secondary-index support died in setup whatever it had asked for. Shared tables
are created on demand from what the running file declared, the composite table
split into indexed and plain variants, and three guards keep the declarations and
the tags honest.

### Corrections

- **The suite counts its own tests.** "The whole suite" had meant whichever
  target ran the most tests, so one of the measured things was setting the
  denominator every figure divided by. `registry/suite-manifest.json` lists every
  test by file and full name, generated from the suite rather than inferred from
  a run, and CI fails if it drifts. Publishing now refuses a row whose test
  population disagrees with it, which catches a results file carried across a
  rename that keeps its old total while naming tests that no longer exist.
- **Every figure on a row comes from one region.** A headline came from the
  target's best-matching region while its tier split and raw counts stayed on the
  baseline region's basis. Correctness never had to reconcile, because each tier
  had its own denominator; divergence is additive, so it does.
- **The per-region overlay is matched to the run it describes**, rather than
  keyed on the date real AWS was last swept, which had put a later run's figures
  on an earlier run's page.
- **A methodology claim was wrong.** The page said that measuring divergence over
  the whole suite stops an engine implementing a sliver from posting a perfect
  score. It doesn't: zero fails is 0.0% divergence at any coverage. What does hold
  is the identity the page now states - a test going from failing to skipped
  leaves both numerators together over the same denominator, so withdrawal costs
  exactly as much coverage as it gains divergence, and is disclosed rather than
  silent.
- **The baseline row is measured rather than pinned** once real AWS has been
  observed across the whole suite. It runs in three passes and only the main one
  reached the published artefact, so the row had claimed a full suite on a run
  that recorded less. The passes are merged before scoring, each with its own
  capture date, and the row stays pinned and says so until all three report.
- **The Atom feed carries no letter on any run measured before criteria version 1
  took effect.** It had been rewriting each entry's summary with a grade the run
  never had, while leaving `<updated>` alone so no subscriber re-notified.
- **Badges publish the grade** under a `parity` label, having still been
  publishing the correctness percentage the board retired under a `conformance`
  label. The endpoint URL is unchanged; a badge whose target has no results this
  run reads `no data` rather than disappearing, because the URL sits in other
  people's READMEs.
- Two more regional splits are admitted, both `BatchGetItem` with an empty
  `RequestItems` map. The nesting-depth row was rewritten from a full 32-region
  capture, having been written from four.
- A build of an engine nests under it rather than taking a row beside it, and
  `maintainedByAuthor` is keyed on the project, so it now reads `true` for the
  WebAssembly build. That build runs in CI like every other target, where its row
  had been refreshed by hand.
- The board leads with the highest-graded engine, since the baseline moved into a
  panel above the standings. Where that is the board author's own engine, the
  conflict-of-interest disclosure sits on the card.
- The Region column is gone. It named the cohort a target matched at its best
  rate, which read as breadth. The count sits beside the figure instead, and the
  cohort listing stays on the target page.
- Each target lists how it is actually distributed, with the project's own page
  for each. These are the only claims on the board the suite does not measure, so
  each carries the link that backs it.

## 2026-07-21 (2.1.0)

Grew to 982 tests, up 28, all characterised against real DynamoDB across the
per-region ground truth 2.0.0 put in place. New coverage is PartiQL's
RETURNING clause; the GSI lifecycle also joins the ground truth, and the
sweep's drift classifier gains a converged case.

- PartiQL RETURNING (#103, #105): the clause pinned across every PartiQL
  surface. DELETE accepts only `RETURNING ALL OLD *` and rejects the other
  three variants with a 400, the message pinned; UPDATE accepts all four
  ALL/MODIFIED x OLD/NEW forms, where MODIFIED returns just the changed
  attribute and drops the key. The empty-projection edges are pinned too: a
  MODIFIED projection that resolves to nothing - a nested leaf, a list index,
  a batch statement - returns `Items: []` rather than a keyed row.
  BatchExecuteStatement honours RETURNING; ExecuteTransaction rejects it. The
  non-upsert paths round it out: INSERT on an existing item, and UPDATE or
  DELETE behind a false predicate, fail ConditionalCheckFailed and leave the
  item untouched.
- PartiQL RETURNING over list indices (#102): the MODIFIED projection shapes
  for a list-index `SET` or `REMOVE`, pinned against real AWS. The projection
  reads the literal index against the resulting list (`MODIFIED NEW *`) or the
  prior list (`MODIFIED OLD *`): an in-range index returns its element, an
  out-of-range one returns nothing, and multiple changed indices pack into a
  dense list in ascending index order. So a non-zero index collapses to one
  element, an append projects only when the index lands inside the new list,
  and removing the last index yields nothing under NEW while a middle REMOVE
  returns the shifted element. Setting an index on an absent attribute is
  rejected, not auto-created. In BatchExecuteStatement a member that fails to
  parse surfaces per-statement with the short `Code: ValidationError`, the same
  Code as an execution failure, and does not fail the batch.
- GSI lifecycle in the ground truth (#100): the 14 UpdateTable GSI lifecycle
  tests are now observed by the weekly sweep and recorded as per-region ground
  truth. They are the one slice the gating run drops for runtime, so they were
  the one slice without a real-AWS answer; the sweep records them without
  slowing the gate.
- Drift classification (#104): a drift where every region moves off the pinned
  answer at once is now classified as converged rather than moved, with the
  converged path covered end to end.

## 2026-07-17 (2.0.0)

Per-region scoring lands complete. 2.0.0-pre put the scoring logic in place,
comparing each target against every region's recorded answer, but the
evidence half was never wired: no test recorded what a target actually
answered and the classifier never read one, so a fail could not be credited
to a region the target matched and the score could only ever subtract. 2.0.0
closes that loop, and the seed split runs its whole lifecycle in the same
release.

What changed:

- The split tests now record what the target actually answered
  (`src/observation-sink.ts`), in the same shape the registry stores each
  region's answer, and the classifier carries it onto the verdict. An engine
  that matches a rejecting region on a split is now scored as passing in that
  region. Evidence only ever redeems a committed fail: a pass keeps the
  committed assertion's deliberate wording tolerance and is never held to the
  byte-exact recorded string. Committed results predate the capture, so
  published scores move on each target's next run, not in this change.
- Headline ties now prefer a region the registry characterises. A region
  absent from every split row ties the top score by having nothing recorded
  about it, and the Region column must not answer "conformant to what?" with
  a region the suite knows nothing about. Only the label is affected; a
  strictly higher score still wins whatever its source.
- The seeded `{ NULL: false }` split closed its own loop. eu-west-2 and
  eu-central-1 were the last regions accepting it; by the 2026-07-17 sweep
  both reject it again, so every region agrees, the split is retired, and its
  test asserts the shared rejection. The detect, admit and reconcile path the
  pre-release introduced, exercised end to end within days.
- A tooling test now asserts every tracked file is text, after a raw NUL
  byte used as a delimiter in one source file made grep classify the file as
  binary and silently skip it.

## 2026-07-13 (2.0.0-pre)

The scores barely move in this release, but what they mean has changed.

Until now the suite pinned one region, eu-west-2, as ground truth. That was
quietly unfair: real DynamoDB disagrees with itself in a handful of places,
and a one-region baseline takes a side without saying so. The clearest case
is the `{ NULL: false }` attribute value - accepted and normalised to
`{ NULL: true }` in eu-west-2 and eu-central-1, rejected with a
ValidationException in us-east-1 and ap-southeast-2. An engine matching
us-east-1 on that behaviour was marked non-conformant for doing exactly what
real DynamoDB does in Virginia. From 2.0.0, ground truth is per region.

What changed:

- A weekly sweep runs the full suite against real DynamoDB in every
  commercial region and publishes per-region ground truth
  (`.github/workflows/sweep.yml`, `ground-truth/`). It gates nothing: PR
  scoring stays offline and deterministic.
- Confirmed regional splits live in a checked-in registry
  (`registry/splits.json`), each row carrying what every named region
  actually returned, when, and who admitted it. Detection is automatic;
  admission is not. The sweep files an issue with the evidence, and only a
  human commits a row. The registry ships seeded with the `{ NULL: false }`
  split.
- Each target is scored against every observed region's expectations, and
  its published number is its best-matching region - named in the results
  table's new Region column, with the full per-region view in
  `results/summary.json` (a versioned, additive artefact; the per-target
  `results/<slug>.json` files are unchanged in shape).
- A third result state, indeterminate, for a failed observation: a timeout,
  an exhausted throttle, a transport fault. It is excluded from both sides
  of the score and cannot become a split, a registry row, or a fail. An
  absent answer is not a different answer.
- Region health is tracked in `registry/regions.json`. A region that cannot
  complete a sweep is published as unresolved rather than silently omitted;
  two consecutive misses drop it from the scored set and page a maintainer
  in the same act.

One deliberate departure from the RFC that proposed this (#75): the RFC
suggested a behaviour conforms if it matches *any* real region. 2.0.0
scores each target against one region at a time and headlines the best
match, so a target only passes a behaviour when at least one real region
does what it did, and its headline reflects one coherent region rather than
a mix. Match-any scoring would have accepted an engine that combines
eu-west-2's answer on one behaviour with us-east-1's on another - a
deployment that exists nowhere. That is stricter than the RFC asked for,
and it is deliberate.

No score moves at release: the one admitted split pins eu-west-2, which is
the only region in the health record until the first sweep runs. Per-target
deltas will be published once the sweep admits more regions; the expected
movement is roughly a tenth of a percent for the six engines that match
us-east-1 on the `{ NULL: false }` split.

The suite also grew to 954 tests, up 81, all characterised against real
DynamoDB - the control-plane pins in eu-west-2, everything else across four
regions (eu-west-2, eu-central-1, us-east-1, ap-southeast-2):

- UpdateTable AttributeDefinitions reconciliation (#77, #78, #79):
  delta-fed GSI adds merge into the stored union rather than replacing it, a
  conflicting redeclaration of an existing key keeps the stored type, and
  deleting a GSI prunes only its orphaned key attributes. An unused
  definition on an add is silently dropped where CreateTable rejects the
  same shape.
- ProjectionExpression validation (#81): duplicate paths, alias collisions
  and parent/child overlaps rejected identically on GetItem, Query, Scan and
  BatchGetItem, pinned with exact messages; legal shared-prefix projections
  guarded as accepted; GetItem's misfiled validation tests rehomed into
  Tier 3.
- Expression-size limit (#80): every expression parameter caps at 4096
  bytes, measured on the raw string before ExpressionAttributeNames
  substitution - 4096 accepted, 4097 rejected, on all five expression
  surfaces. No tracked target enforces this limit today, so the Tier 3
  movement it causes is new coverage, not a regression.
- Empty set members (#82): empty strings in an SS and zero-length members
  in a BS are accepted and round-trip intact through every write path,
  and contains() can find them; an empty NS member and duplicate empty
  members are rejected, with messages pinned. One existing assertion got
  stricter: the empty-binary round-trip now asserts byte length zero.

## 2026-07-01

Grew to 873 tests, up 49, all characterised against real DynamoDB in eu-west-2.
New coverage in three areas:

- ConsumedCapacity: the transactional read/write split on a same-token replay and
  on ExecuteTransaction, and a correction that single-item operations report the
  aggregate CapacityUnits and omit the split, which is transactional-only.
- Empty-binary key values: rejected as a top-level ValidationException on every
  path, including secondary-index keys and inside transactions, mirroring the
  empty-string rejection.
- Expression, limit and response-shape parity: KeyConditionExpression operand and
  nested-path rules, ExpressionAttributeNames/Values hygiene, projection
  validation and list-index fidelity, reversed-bounds BETWEEN, read-path
  key-length and segment caps, whitespace numbers, batch unprocessed fields and
  cross-table projection mixing, the bare no-op upsert, multi-subpath
  UPDATED_NEW, filter operand ordering, hash-only-GSI pagination, and CreateTable
  spec validation.

## 2026-06-30

Grew to 824 tests, up 7, in two parts: two sibling-parity gaps where one half of
a rule was pinned and the other was not, and the capacity accounting of
conditional and idempotent transactional writes. All characterised against real
DynamoDB in eu-west-2.

The first covers the LSI side of the INCLUDE-projection-without-NonKeyAttributes
rejection; the GSI side already had it. An LSI declared with ProjectionType
INCLUDE and no NonKeyAttributes is rejected as a ValidationException in tier1 and
pinned to the exact message in tier3, the same wording the GSI case returns.

The second pins the Query message for Select SPECIFIC_ATTRIBUTES with no
ProjectionExpression, which Scan already had. Query and Scan enforce the same rule
but word it differently: Query wraps the phrase in the "1 validation error
detected:" envelope, Scan returns it bare.

The transaction cases settle what a conditional TransactWriteItems actually costs.
A passing condition adds no read capacity: a conditional write bills the same 2 WCU
per sub-1KB item as an unconditional one, and a standalone ConditionCheck costs 2
WCU, billed as write not read. Idempotent replay splits the accounting - the first
call reports 2 write capacity units, a same-token replay within the window reports
2 read capacity units for re-reading the stored result. A failing condition cancels
the transaction, and the response carries no ConsumedCapacity at all. Answers #27.

## 2026-06-26

Grew to 817 tests, up 55, covering DynamoDB's 32-level document nesting limit,
number-set equality precision, Number format on PutItem, and a sweep of
parameter-combination rejections behind a new negative-path filter. The nesting cases
pin the boundary on both paths - a stored item via PutItem and an ExpressionAttributeValue
in a ConditionExpression - accepting 31 levels of map nesting and rejecting 32 with the
same ValidationException, captured against real DynamoDB in eu-west-2. The
expression-value error comes back bare, before the condition is evaluated, not wrapped
as an invalid-value message. The precision case pins that two number sets differing
only in the last of 18 digits are distinct, where an f64 comparison would collapse them
and report a match.

A negative-path tag now marks every wholly-rejection describe across all three tiers, so
a run can select or exclude the rejection class with `--tags-filter` - something
directory filtering cannot do, because the negative describes are not all under tier3/.
The new rejection cases it makes filterable pin parameter combinations that are each
well-formed but illegal together, caught before any read: Scan parity for the
Select/ProjectionExpression and consistent-read-on-a-GSI rules already held on Query;
DeleteItem and BatchGetItem rejecting a legacy non-expression parameter mixed with its
modern expression equivalent; and three CreateTable contradictions - PAY_PER_REQUEST
with a ProvisionedThroughput, a GSI INCLUDE projection with no NonKeyAttributes, and a
stream left disabled while a StreamViewType is set. Each was characterised against real
DynamoDB in eu-west-2 and asserts the contractual phrase, floating the region-varying
envelope.

The Number format cases pin which N strings DynamoDB accepts, how it normalises them on
read-back, and which it rejects. A leading '+' on the mantissa is accepted and dropped
(+5 stored as 5), along with the bare-decimal and trailing-dot forms (.5, 5., 1.e5);
1+2, 1.2.3, +e2, a digitless exponent, and any surrounding or internal whitespace are
rejected with a ValidationException. A '+'-prefixed numeric sort key normalises to the
same key as its bare form. Captured against real DynamoDB in us-east-1.

## 2026-06-24

Grew to 762 tests, up 18, covering a malformed value in the lookup Key of a
TransactWriteItems Update, Delete, or ConditionCheck - the path a Put item key does
not take. Captured across four regions (eu-west-2, us-east-1, ap-southeast-2,
eu-central-1), where every string was identical, so they pin exactly. An empty-string
Key surfaces as a top-level ValidationException with the same message a Put item key
gives; a wrong-typed or non-scalar Key cancels with a ValidationError reason carrying
"The provided key element does not match the schema" - the key-only form, not the
"Type mismatch for key" message the item-key path returns. The same run confirmed the
BatchWriteItem table-key schema-mismatch message is region-invariant.

## 2026-06-23

Grew to 744 tests, up 8, pinning the Select / ProjectionExpression rules on Query
and Scan. A ProjectionExpression is only valid with Select SPECIFIC_ATTRIBUTES, and
ALL_PROJECTED_ATTRIBUTES is only valid with an IndexName; real DynamoDB rejects both
with a ValidationException before reading anything. The cases span ALL_ATTRIBUTES,
COUNT, and ALL_PROJECTED_ATTRIBUTES, including the request that breaks both rules at
once, where AWS reports the ProjectionExpression one. They assert the contractual
phrase, so they hold whether or not the engine carries the wrapper AWS adds on Query
but not Scan.

## 2026-06-22

Grew to 736 tests, up 30, covering what TransactWriteItems and BatchWriteItem do
with an item whose key value is malformed - the wrong type, non-scalar, or an
empty string - across both table and index keys. PutItem already covered this;
the transactional and batch paths covered none of it.

Characterising it against real AWS turned up a split worth pinning. An
empty-string key value is rejected by up-front input validation, so even inside a
transaction it surfaces as a top-level ValidationException. A wrong-typed or
non-scalar key value is caught while the transaction runs, so it comes back as a
TransactionCanceledException carrying a ValidationError reason rather than a
top-level error. BatchWriteItem has no cancellation path, so every variant there
is a plain ValidationException. The tests pin both halves, which catches two
opposite mistakes: an engine that wraps the empty-string case as a cancellation,
and one that surfaces the type-mismatch case as a top-level error.

## 2026-06-21

Grew to 706 tests, up 7, tightening secondary-index behaviour in Tier 1. Query
and Scan on a GSI or LSI now assert sparse membership: an item that omits the
index key stays off the index but remains on the base table. And PutItem now
rejects an item whose GSI or LSI key value is the wrong type, non-scalar, or an
empty string while the base-table keys are valid, holding an index key to its
declared scalar type the same way a table key is held.

## 2026-06-09

Real DynamoDB in eu-west-2 reworded a chunk of its validation errors, and the
Tier 3 error-message tests moved with it. They now assert the contract the error
carries - its type, the field it objects to, and the constraint - rather than the
exact prose, because AWS varies the wrapper, the echoed input value and the field
casing from one region to the next. A four-region capture in June found eu-west-2
and eu-central-1 on the new wording and us-east-1 and ap-southeast-2 still on the
old, so the line between contract and cosmetic is drawn from what is invariant
across all four.

This moves some Tier 3 numbers. Targets that were only ever marked down for
wording DynamoDB itself renders inconsistently now pass those checks, so their
Tier 3 scores rise: the suite has stopped counting a cosmetic difference as a
behavioural one. Genuine behavioural divergences are still pinned exactly, for
example PutItem with a { NULL: false } attribute, which DynamoDB now accepts in
eu-west-2 and normalises to { NULL: true }.

## 2026-05-28

Grew to 699 tests, up 15 on the previous run: seven more in Tier 1 and eight
more in Tier 2.

Tier 1 picked up two behaviours. A GetItem or BatchGetItem whose projection
matches nothing on a present item still returns that item as an empty result,
rather than treating it as absent. And the TableId from CreateTable matches the
one DescribeTable reports, holding stable across repeated calls rather than
being minted fresh each time.

Tier 2 picked up PartiQL writes with a non-key WHERE predicate. DELETE and
UPDATE evaluate the whole predicate, so a false one fails with
ConditionalCheckFailed and leaves the item untouched, a write WHERE that omits
the primary key is rejected, and a DELETE on an absent key is a silent no-op.

## 2026-05-26

Grew to 684 tests with a control-plane and table-configuration sweep: the
CreateTable/UpdateTable config parameters and the secondary control-plane
operations (limits, backups and PITR, exports and imports, Kinesis, resource
policies, contributor insights), each characterised against real AWS and
probe-skipped where a target doesn't implement it.

The published percentage changed with it. It now measures correctness over
implemented operations, Pass / (Pass + Fail), so skips no longer count against
the score. A skip is honest scope; a fail is a bug.

## 2026-05-24

Grew to 625 tests, up 24 on the previous run: eleven more in Tier 1 and
thirteen more in Tier 3, tightening coverage of core operations and the strict
edge cases.

## 2026-05-23

ExtendDB joined the run as a target. The suite itself held steady at 601 tests.

## 2026-04-27

Grew to 601 tests, up 29, and every new test landed in Tier 3: a broader strict
surface spanning validation ordering, exact error messages, service limits, and
the legacy request shapes. Floci and Ministack were added to the run as targets
the same day.

## 2026-04-24

Grew to 572 tests, up 46 on the first run: thirty-six more in Tier 1 and ten
more in Tier 2, deepening coverage of the core and complete-feature behaviour.

## 2026-03-23

The suite was established with 526 tests across the three tiers (267 Tier 1, 93
Tier 2, 166 Tier 3), run against Dynalite, DynamoDB Local, Dynoxide, and
LocalStack, with live AWS DynamoDB as the baseline.
