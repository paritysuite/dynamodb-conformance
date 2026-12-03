import { test } from "node:test";
import assert from "node:assert/strict";

import { capabilityTallies, CAPABILITIES, CAPABILITY_GROUPS } from "./scoring.mjs";
import { renderCapabilityCards, renderFeatureSummary, renderTargetCapabilities } from "./capabilities.mjs";

// A tag manifest like the suite publishes: (file, top-level describe title) -> tags,
// plus schema 2's `tests` map for tags applied below the describe.
const manifest = {
  schema: 2,
  describes: {
    "tests/tier2/partiql/executeStatement.test.ts": { "ExecuteStatement — PartiQL": ["partiql", "data-plane"] },
    "tests/tier1/query/gsi.test.ts": { "Query — GSI": ["query", "data-plane", "gsi"] },
    "tests/tier1/getItem/projection.test.ts": { "GetItem — projection": ["get-item", "data-plane"] },
  },
  tests: {
    "tests/tier1/getItem/projection.test.ts": {
      "GetItem — projection": { "legacy AttributesToGet": ["legacy"] },
    },
  },
};

// The same manifest as a reader on schema 1 would see it: no `tests` map.
const schema1Manifest = { schema: 1, describes: manifest.describes };

// Raw Vitest output: one file with an absolute (CI) path, one with a repo-relative
// path, to prove the join normalises both to the "tests/..." tail.
const raw = {
  testResults: [
    {
      name: "/home/runner/work/dynamodb-conformance/dynamodb-conformance/tests/tier2/partiql/executeStatement.test.ts",
      assertionResults: [
        { ancestorTitles: ["ExecuteStatement — PartiQL"], status: "passed" },
        { ancestorTitles: ["ExecuteStatement — PartiQL"], status: "failed" },
      ],
    },
    {
      name: "tests/tier1/query/gsi.test.ts",
      assertionResults: [
        { ancestorTitles: ["Query — GSI"], status: "passed" },
        { ancestorTitles: ["Query — GSI"], status: "skipped" },
      ],
    },
    {
      // One describe holding a legacy test and a sibling that is not legacy.
      // Only the tagged one may reach the legacy column.
      name: "tests/tier1/getItem/projection.test.ts",
      assertionResults: [
        { ancestorTitles: ["GetItem — projection"], title: "legacy AttributesToGet", status: "passed" },
        { ancestorTitles: ["GetItem — projection"], title: "plain projection", status: "passed" },
      ],
    },
  ],
};

const byKey = (caps) => Object.fromEntries(caps.map((c) => [c.key, c]));

test("capabilityTallies joins results to the manifest by (file, describe title)", () => {
  const caps = byKey(capabilityTallies(raw, manifest));
  // partiql: one pass + one fail across the partiql file -> partial
  assert.deepEqual(
    [caps.partiql.passed, caps.partiql.failed, caps.partiql.skipped, caps.partiql.state],
    [1, 1, 0, "partial"],
  );
  // gsi: one pass + one skip from the gsi file -> partial (works, with a gap)
  assert.deepEqual(
    [caps.gsi.passed, caps.gsi.skipped, caps.gsi.state],
    [1, 1, "partial"],
  );
});

test("capabilityTallies counts only declared capability columns, ignoring other tags", () => {
  const caps = byKey(capabilityTallies(raw, manifest));
  // 'query' and 'data-plane' are real tags but not capability columns, so they
  // contribute to no column. Capabilities never seen stay at zero -> unsupported.
  assert.equal(caps.query, undefined);
  assert.equal(caps.transactions.total, 0);
  assert.equal(caps.transactions.state, "unsupported");
});

test("capabilityTallies returns one entry per capability column, in order", () => {
  const caps = capabilityTallies(raw, manifest);
  assert.deepEqual(caps.map((c) => c.key), CAPABILITIES.map((c) => c.key));
});

test("capabilityTallies counts a per-test tag but not its untagged sibling", () => {
  const caps = byKey(capabilityTallies(raw, manifest));
  // Two tests in that describe, one tagged legacy. Only that one lands in the
  // legacy column; the sibling is a plain projection test and must not.
  assert.deepEqual([caps.legacy.passed, caps.legacy.total], [1, 1]);
});

test("capabilityTallies still tallies describe-level tags with per-test tags present", () => {
  const caps = byKey(capabilityTallies(raw, manifest));
  assert.deepEqual([caps.partiql.passed, caps.partiql.failed], [1, 1]);
  assert.deepEqual([caps.gsi.passed, caps.gsi.skipped], [1, 1]);
});

test("capabilityTallies falls back to describe-level tags on a schema 1 manifest", () => {
  const caps = byKey(capabilityTallies(raw, schema1Manifest));
  // No `tests` map, so the legacy test is invisible as legacy - but nothing
  // throws and every describe-level column tallies as before.
  assert.equal(caps.legacy.total, 0);
  assert.deepEqual([caps.partiql.passed, caps.partiql.failed], [1, 1]);
  assert.deepEqual([caps.gsi.passed, caps.gsi.skipped], [1, 1]);
});

test("capabilityTallies counts a tag once when a test repeats one from its describe", () => {
  const dupManifest = {
    schema: 2,
    describes: { "tests/tier1/query/gsi.test.ts": { "Query — GSI": ["query", "data-plane", "gsi"] } },
    tests: { "tests/tier1/query/gsi.test.ts": { "Query — GSI": { "a gsi query": ["gsi"] } } },
  };
  const dupRaw = {
    testResults: [
      {
        name: "tests/tier1/query/gsi.test.ts",
        assertionResults: [{ ancestorTitles: ["Query — GSI"], title: "a gsi query", status: "passed" }],
      },
    ],
  };
  const caps = byKey(capabilityTallies(dupRaw, dupManifest));
  assert.deepEqual([caps.gsi.passed, caps.gsi.total], [1, 1]);
});

test("capabilityTallies degrades to unsupported with no manifest, rather than crashing", () => {
  const caps = byKey(capabilityTallies(raw, undefined));
  assert.ok(caps.partiql);
  assert.equal(caps.partiql.total, 0);
  assert.equal(caps.partiql.state, "unsupported");
});

// A model shaped like buildModel's output, enough to render the grid.
const model = {
  targets: ["dynamodb", "dynoxide", "extenddb"],
  perTarget: {
    dynamodb: { display: "DynamoDB", currentVersion: "live (AWS)", baseline: true },
    dynoxide: {
      display: "Dynoxide",
      currentVersion: "0.10.0",
      capabilities: [
        { key: "gsi", label: "GSI", state: "supported", passed: 26, failed: 0, skipped: 0 },
        { key: "partiql", label: "PartiQL", state: "supported", passed: 35, failed: 0, skipped: 0 },
      ],
    },
    extenddb: {
      display: "ExtendDB",
      currentVersion: "v0.1.1",
      capabilities: [
        { key: "partiql", label: "PartiQL", state: "unsupported", passed: 0, failed: 0, skipped: 42 },
      ],
    },
  },
};

test("renderCapabilityCards folds to one card per target, with both group headings and every capability", () => {
  const html = renderCapabilityCards(model);
  // A card per target, counted by the link that heads it rather than by the
  // display name appearing anywhere: "DynamoDB" also occurs in the "Core
  // DynamoDB" group heading, so a name match passed for a target with no card.
  for (const slug of ["dynoxide", "extenddb"]) {
    assert.match(html, new RegExp(`href="/targets/${slug}"`), `missing card for ${slug}`);
  }
  // both group headings, and every capability label, appear in each fold
  for (const g of CAPABILITY_GROUPS) assert.ok(html.includes(g.label), `missing group ${g.label}`);
  for (const c of CAPABILITIES) assert.ok(html.includes(c.label), `missing capability ${c.label}`);
  // glyph + spoken label travel together (colour never alone)
  assert.match(html, /Dynoxide GSI: supported \(26 pass\)/);
});

test("renderCapabilityCards escapes target names rather than injecting markup", () => {
  const evil = {
    targets: ["x"],
    perTarget: { x: { display: "<script>alert(1)</script>", currentVersion: "1", capabilities: [] } },
  };
  const html = renderCapabilityCards(evil);
  assert.doesNotMatch(html, /<script>alert/);
  assert.match(html, /&lt;script&gt;/);
});

// The baseline is left out of every capability view by definition: its row was
// supported in every column, so it read as a row of ticks a reader could do
// nothing with. This asserts it on the renderer that still ships - the only
// test of that filter used to sit on the wide grid, which no page renders any
// more, so deleting the grid would otherwise have taken the coverage with it.
test("renderCapabilityCards leaves the baseline out", () => {
  const html = renderCapabilityCards(model);
  assert.doesNotMatch(html, /href="\/targets\/dynamodb"/);
  assert.match(html, /href="\/targets\/dynoxide"/);
});

test("directory feature summaries preserve measured states and distinguish missing evidence", () => {
  const target = { capabilities: [
    { key: "gsi", state: "supported", passed: 10, failed: 0, skipped: 0 },
    { key: "lsi", state: "partial", passed: 5, failed: 2, skipped: 0 },
    { key: "partiql", state: "unsupported", passed: 0, failed: 0, skipped: 8 },
    { key: "transactions", state: "failing", passed: 0, failed: 4, skipped: 0 },
  ] };
  const html = renderFeatureSummary(target);
  assert.match(html, /10 pass/);
  assert.match(html, /5 pass, 2 fail/);
  assert.match(html, /partially supported/);
  assert.match(html, /not supported/);
  assert.match(html, /failing/);
  assert.match(html, /not tested/);
  assert.doesNotMatch(html, /Backups/);
  assert.match(renderFeatureSummary(target, "wider"), /Backups/);
});

// Not an escaping test, deliberately. Every value this renderer interpolates is
// either a CAPABILITIES constant or formatNumber output, so esc() has nothing
// attacker-shaped to catch and a payload-through-esc test passes whether or not
// esc() is there at all. What IS worth pinning is the coercion that makes that
// true: a non-numeric count becomes "NaN", never markup. If a future change
// routes a raw value into this renderer, this test stops describing it and the
// escaping question becomes live again.
test("a non-numeric count is coerced by the formatter, never interpolated raw", () => {
  const target = { capabilities: [{ key: "gsi", state: "supported", passed: '"><script>alert(1)</script>', failed: 0, skipped: 0 }] };
  const html = renderFeatureSummary(target);
  assert.match(html, /title="NaN pass"/);
  assert.doesNotMatch(html, /script>alert/);
});

// A single-target page hands the card renderer a model of one. Keeping the
// adapter in lib/ rather than in the 11ty config is what lets this be tested.
test("a target's own capability card is the card renderer over a model of one", () => {
  const target = { slug: "x", display: "X", currentVersion: "1.0.0", capabilities: [
    { key: "gsi", state: "supported", passed: 1200, failed: 0, skipped: 0 },
  ] };
  const html = renderTargetCapabilities(target);
  assert.match(html, /href="\/targets\/x"/);
  assert.match(html, /1,200 pass/);
  assert.equal(renderTargetCapabilities(null), "");
  assert.equal(renderTargetCapabilities({}), "");
});

// A feature holding a test that got no answer is graded with that test as a
// fail, as an operation is: it takes the state its tests give, never the
// run-level "?" mark, and its counts say how many got no answer. Read from the
// board a run with unanswered tests in every tier really produces.
test("a feature with a test that got no answer reads as its tests give, counting it as a fail", async () => {
  const { SCENARIOS } = await import("../fixtures/not-scored-models.mjs");
  const { formatNumber } = await import("./numbers.mjs");
  const { areaState } = await import("./scoring.mjs");
  const scenario = SCENARIOS.find((s) => s.mixed);
  const [slug] = scenario.unanswered;
  const target = scenario.build().model.perTarget[slug];
  const unanswered = target.capabilities.filter((c) => c.indeterminate > 0);
  assert.ok(unanswered.length > 0, `${unanswered.length} features hold an unanswered test`);

  const card = renderTargetCapabilities(target);
  const lines = [...card.matchAll(/sr-only">([^<]*)</g)].map((m) => m[1]);
  for (const c of unanswered) {
    const line = lines.find((l) => l.startsWith(`${target.display} ${c.label}: `));
    assert.ok(line, `${c.label} has a line`);
    assert.doesNotMatch(line, /not scored/, `${c.label}: ${line}`);
    assert.ok(line.includes(`${formatNumber(c.indeterminate)} no answer`), `${c.label} counts its unanswered tests: ${line}`);
    // Its state counts the unanswered tests as fails, so it never reads as
    // supported, nor as declined.
    assert.equal(c.state, areaState(c));
    assert.ok(!["supported", "unsupported"].includes(c.state), `${c.label}: ${c.state}`);
  }
  assert.equal([...card.matchAll(/aria-hidden="true">\?</g)].length, 0, "no run-level mark on a graded run");
  const entry = renderFeatureSummary(target, "core") + renderFeatureSummary(target, "wider");
  assert.doesNotMatch(entry, /not scored/);
});

// A feature where nothing was answered, inside a run answered elsewhere, reads
// "no answer", counted as fails, never the run-level "not scored".
test("a feature with nothing answered reads no answer, counted as fails", () => {
  const target = { slug: "x", display: "X", currentVersion: "1", capabilities: [{ key: "gsi", label: "GSI", passed: 0, failed: 0, skipped: 0, indeterminate: 3, total: 3, state: "unanswered" }] };
  const card = renderTargetCapabilities(target);
  assert.match(card, /X GSI: no answer, because 3 tests got no answer, counted as fails \(3 no answer\)/);
  assert.doesNotMatch(card, /not scored|aria-hidden="true">\?</);
  assert.match(renderFeatureSummary(target, "core"), /✗<\/span> no answer/);
});

// A run that got no answer at all observed no feature, so neither its own card
// nor its directory entry may say a feature is supported, partly supported or
// not supported, or count a test for it. Read from the board a run-level
// refusal really produces.
test("a run that got no answer lists every feature as not scored, with no counts", async () => {
  const { SCENARIOS } = await import("../fixtures/not-scored-models.mjs");
  const scenario = SCENARIOS.find((s) => s.name === "an existing project not scored at run level");
  const [slug] = scenario.notScored;
  const target = scenario.build().model.perTarget[slug];
  assert.equal(target.capabilities.length, CAPABILITIES.length);

  const card = renderTargetCapabilities(target);
  const lines = [...card.matchAll(/sr-only">([^<]*)</g)].map((m) => m[1]);
  assert.equal(lines.length, CAPABILITIES.length, `${lines.length} lines for ${CAPABILITIES.length} capabilities`);
  for (const c of CAPABILITIES) {
    assert.ok(lines.includes(`${target.display} ${c.label}: not scored, because the run got no answer`), c.label);
  }
  assert.equal([...card.matchAll(/aria-hidden="true">\?</g)].length, CAPABILITIES.length);
  assert.doesNotMatch(card, /\d+ (pass|fail|skip)\b|supported|failing|✓|✗|◑/);

  const entry = renderFeatureSummary(target, "core") + renderFeatureSummary(target, "wider");
  assert.equal([...entry.matchAll(/<span aria-hidden="true">\?<\/span> not scored</g)].length, CAPABILITIES.length);
  assert.doesNotMatch(entry, /\d+ (pass|fail|skip)\b|supported|failing|not tested/);
});
