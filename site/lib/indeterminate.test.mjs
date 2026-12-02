import { test } from "node:test";
import assert from "node:assert/strict";

import { axesOf, gradeForRow, gradeLineOf, regionClauseOf, scoreEmulator } from "./scoring.mjs";
import { buildSummaryModel } from "./summary.mjs";
import { assemble } from "./summary-source.mjs";
import { buildSummary } from "dynamodb-conformance/scripts/summarise.mjs";
import { testIdentities } from "dynamodb-conformance/scripts/lib/identity.mjs";
import { buildModel } from "./history.mjs";
import { buildLatest, buildRuns } from "./dataset.mjs";

// On an emulator a test that got no answer counts as a fail, and only a run
// that got no answer at all is not scored. The suite decides that once, in
// axesOf: counting it as a fail is the one treatment a target cannot use to
// its advantage, since an unanswered test never scores better than a wrong
// answer.
//
// Four surfaces once restated `failed / count` inline instead of calling
// axesOf, so four surfaces quietly dropped the suite's rule and the site
// published figures the README did not. Nothing caught it because no fixture
// anywhere carried an indeterminate. This is that fixture, and it holds the
// contract on each surface rather than on the helper, since the helper was
// never the thing that was wrong.

const REGION = "eu-west-2";

// 4 passed, 2 failed, 4 got no answer. The unanswered tests count as fails:
// 60.0% divergence at 100.0% coverage. Read as v1 did, it was not scored, and
// with the unanswered tests left out it read 20.0% at 60.0%.
const P = (n) => Array.from({ length: n }, () => ({ status: "passed", meta: {} }));
const F = (n) => Array.from({ length: n }, () => ({ status: "failed", meta: {} }));
const I = (n) =>
  Array.from({ length: n }, () => ({
    status: "failed",
    meta: { indeterminate: { reason: "transport", phase: "request" } },
  }));

const START = "2026-08-01T10:00:00Z";
const docOf = (tier1) => ({
  startTime: Date.parse(START),
  testResults: [
    { name: "/x/tests/tier1/a.test.ts", assertionResults: tier1 },
    { name: "/x/tests/tier2/b.test.ts", assertionResults: [] },
    { name: "/x/tests/tier3/c.test.ts", assertionResults: [] },
  ],
});
const rawDoc = docOf([...P(4), ...F(2), ...I(4)]);
// The run-level twin: every test unanswered, so not scored on any surface.
const refusedDoc = docOf(I(10));

const scored = scoreEmulator("alpha", rawDoc, "1.0.0");
const snapshot = { ...scored, startTime: Date.parse(START), sha: "abc123" };
const refused = scoreEmulator("alpha", refusedDoc, "1.0.0");
const refusedSnapshot = { ...refused, startTime: Date.parse(START), sha: "abc123" };

const regionCounts = (passed, failed, indeterminate) => ({
  region: REGION,
  passed,
  failed,
  skipped: 0,
  indeterminate,
  count: 10,
  tiers: {
    tier1: { p: passed, f: failed, s: 0, i: indeterminate },
    tier2: { p: 0, f: 0, s: 0, i: 0 },
    tier3: { p: 0, f: 0, s: 0, i: 0 },
  },
});
const summaryDocOf = (counts) => ({
  schemaVersion: 1,
  available: true,
  regions: { observed: [REGION], unresolved: [], dropped: [] },
  groundTruth: { slug: "dynamodb", rate: 100, runDate: "2026-08-01", suiteSize: 10 },
  targets: {
    alpha: {
      headline: { region: REGION, rate: null },
      runDate: "2026-08-01",
      version: "1.0.0",
      // A rate written under the earlier criteria, which left unanswered tests out.
      regions: { [REGION]: { ...counts, rate: 66.7 } },
    },
  },
});

// The overlay as buildModel consumes it: keyed by sweep date, each target entry
// carrying its own run date and its regions as a list. `suiteHeadlineRegion` is
// what makes enrichSnapshot rewrite the row from that region rather than
// leaving the snapshot on its own basis.
const overlayOf = (counts) => ({
  available: true,
  byRunDate: {
    "2026-08-01": {
      targets: {
        alpha: {
          runDate: "2026-08-01",
          label: "1 region",
          suiteHeadlineRegion: REGION,
          regions: [{ ...counts, divergenceValue: null, tiers: { tier1: {}, tier2: {}, tier3: {} } }],
        },
      },
    },
  },
});
const overlay = overlayOf(regionCounts(4, 2, 4));
const refusedOverlay = overlayOf(regionCounts(0, 0, 10));

test("the fixture really does carry indeterminates, and its twin is wholly unanswered", () => {
  // Guards the guard: if the marker stopped being honoured, every assertion
  // below would pass against a run with nothing indeterminate in it.
  assert.equal(scored.indeterminate, 4);
  assert.equal(scored.count, 10);
  assert.deepEqual(axesOf(scored), { divergence: 60, coverage: 100 });
  assert.equal(refused.indeterminate, 10);
  assert.deepEqual(axesOf(refused), { divergence: null, coverage: null });
});

test("the scored snapshot counts the unanswered tests as fails; the refused one withholds both figures", () => {
  assert.equal(scored.divergenceValue, 60);
  assert.equal(scored.coverageValue, 100);
  assert.equal(scored.divergence, "60.0%");
  assert.equal(scored.totalValue, 40, "correctness counts them as fails too");
  assert.equal(scored.implemented, 10);
  assert.equal(scored.tiers.tier1.divergenceValue, 60);
  assert.equal(refused.divergenceValue, null);
  assert.equal(refused.coverageValue, null);
  assert.equal(refused.totalValue, null);
  assert.equal(refused.tiers.tier1.divergenceValue, null);
});

test("the region entry and its tiers count the unanswered tests as fails, and the rate is rederived", () => {
  const region = buildSummaryModel(summaryDocOf(regionCounts(4, 2, 4))).targets.alpha.regions.find((r) => r.region === REGION);
  assert.equal(region.divergenceValue, 60);
  assert.equal(region.rate, 40, "4 passes over 10 implemented, not the stored 66.7");
  // The tier under it has to agree, or the drilldown contradicts the row above.
  assert.equal(region.tiers.tier1.divergenceValue, 60);
  assert.equal(region.tiers.tier1.coverageValue, 100);
  const none = buildSummaryModel(summaryDocOf(regionCounts(0, 0, 10))).targets.alpha.regions.find((r) => r.region === REGION);
  assert.equal(none.divergenceValue, null, "a region that answered nothing has no divergence");
  assert.equal(none.rate, null);
  assert.equal(none.tiers.tier1.divergenceValue, null);
  assert.equal(none.tiers.tier1.coverageValue, null);
});

test("the standings row carries the figures for a run with unanswered tests, and none for a refused run", () => {
  const row = buildModel([snapshot]).latest.standings.find((r) => r.slug === "alpha");
  assert.equal(row.divergenceValue, 60);
  assert.equal(row.coverageValue, 100);
  assert.notEqual(gradeForRow(row).letter, null);
  const none = buildModel([refusedSnapshot]).latest.standings.find((r) => r.slug === "alpha");
  assert.equal(none.divergenceValue, null, "a refused run must not publish divergence");
  assert.equal(none.coverageValue, null, "a refused run must not publish coverage");
  assert.equal(none.divergence, "-");
  assert.equal(none.coverage, "-");
});

test("the overlay applies to a run with unanswered tests, and cannot give a refused run a figure", () => {
  const row = buildModel([snapshot], overlay).latest.standings.find((r) => r.slug === "alpha");
  assert.equal(row.hasRegions, true, "the overlay must have been applied at all");
  assert.equal(row.divergenceValue, 60);
  assert.equal(row.coverageValue, 100);
  assert.equal(row.headlineRegion, REGION);
  const none = buildModel([refusedSnapshot], refusedOverlay).latest.standings.find((r) => r.slug === "alpha");
  assert.equal(none.hasRegions, true);
  assert.equal(none.divergenceValue, null, "the overlay must not recompute a withheld figure");
  assert.equal(none.coverageValue, null);
});

test("a row with unanswered tests takes its headline region's counts, as any graded row does", () => {
  // Unanswered tests are the same absence in every region, so the row is one
  // region's measurement throughout, as every graded row is.
  const elsewhere = structuredClone(overlay);
  const entry = elsewhere.byRunDate["2026-08-01"].targets.alpha;
  entry.regions = [{ ...entry.regions[0], region: "us-east-1", passed: 5, failed: 1 }];
  entry.suiteHeadlineRegion = "us-east-1";
  const row = buildModel([snapshot], elsewhere).latest.standings.find((r) => r.slug === "alpha");
  assert.equal(row.hasRegions, true, "the overlay must have been applied at all");
  assert.deepEqual([row.passed, row.failed, row.indeterminate, row.count], [5, 1, 4, 10]);
  assert.equal(row.divergenceValue, 50, "1 wrong answer and 4 with no answer, of 10");
  assert.equal(row.headlineRegion, "us-east-1");
});

test("a run with unanswered tests moves in the timeline like any graded run; a refused one has no figure", () => {
  const clean = {
    ...scoreEmulator("alpha", { ...docOf([...P(8), ...F(2)]), startTime: Date.parse("2026-07-01T10:00:00Z") }, "1.0.0"),
    startTime: Date.parse("2026-07-01T10:00:00Z"),
    sha: "clean1",
  };
  const series = buildModel([clean, snapshot]).perTarget.alpha.series;
  assert.equal(series.length, 2, "both runs must be in the timeline");
  assert.equal(series[0].divergenceValue, 20, "the clean run keeps its figure");
  assert.equal(series[1].divergenceValue, 60);
  assert.equal(series[1].movement.state, "regressed");
  assert.equal(series[1].movement.delta, 40);

  const refusedSeries = buildModel([clean, refusedSnapshot]).perTarget.alpha.series;
  assert.equal(refusedSeries[1].divergenceValue, null, "the refused run must publish none");
  assert.equal(refusedSeries[1].coverageValue, null, "coverage is withheld on the same terms");
  // Movement between a measured run and an unmeasured one is not a delta.
  assert.equal(refusedSeries[1].movement.delta, null, "there is no movement to or from a non-figure");
});

test("the JSON endpoints publish the same figures the pages do", () => {
  const site = { url: "https://example.test", description: "d", dataAttribution: "a" };
  for (const [snap, ov, want] of [[snapshot, overlay, 60], [refusedSnapshot, refusedOverlay, null]]) {
    const conformance = buildModel([snap], ov);
    const inLatest = buildLatest(conformance, site).targets.find((t) => t.slug === "alpha");
    const inRuns = buildRuns(conformance, site).runs[0].targets.find((t) => t.slug === "alpha");
    for (const t of [inLatest, inRuns]) {
      assert.equal(t.divergence.value, want, "divergence");
      assert.equal(t.coverage.value, want == null ? null : 100, "coverage");
      assert.equal(t.correctness.value, want == null ? null : 40, "correctness");
    }
  }
});

// ── A row with an unanswered test end to end, from the suite's own summary ──
//
// Built with the suite's buildSummary rather than a hand-written summary, so
// the row reaching the board is the one a real run produces.

const unansweredDoc = (startTime) => ({
  startTime,
  testResults: [
    { name: "/x/tests/tier1/a.test.ts", assertionResults: [...P(8), ...F(1), ...I(1)] },
    { name: "/x/tests/tier2/b.test.ts", assertionResults: [] },
    { name: "/x/tests/tier3/c.test.ts", assertionResults: [] },
  ],
});
const letteredDoc = (startTime) => ({
  startTime,
  testResults: [
    { name: "/x/tests/tier1/a.test.ts", assertionResults: [...P(9), ...F(1)] },
    { name: "/x/tests/tier2/b.test.ts", assertionResults: [] },
    { name: "/x/tests/tier3/c.test.ts", assertionResults: [] },
  ],
});

const RUN = "2026-09-01";
const RUN_START = Date.parse(`${RUN}T10:00:00Z`);
// Named to sort first by name, so a row placed last is the grade order at work.
const FIXTURE = { lettered: "zz-lettered-fixture", unanswered: "aa-unanswered-fixture" };

function endToEnd() {
  const docs = { [FIXTURE.lettered]: letteredDoc(RUN_START), [FIXTURE.unanswered]: unansweredDoc(RUN_START) };
  const health = { regions: { [REGION]: { lastResolved: RUN, consecutiveUnresolved: 0 }, "us-east-1": { lastResolved: RUN, consecutiveUnresolved: 0 } } };
  const summary = buildSummary(
    [
      // The ground truth dates the sweep the overlay is keyed on.
      { slug: "dynamodb", raw: letteredDoc(RUN_START), sidecar: null, version: "live", runDate: RUN },
      ...Object.entries(docs).map(([slug, raw]) => ({ slug, raw, sidecar: null, version: "1.0.0", runDate: RUN })),
    ],
    { registry: { splits: [] }, health, suiteTests: testIdentities(letteredDoc(RUN_START)) },
  );
  const overlay = { available: true, ...assemble([{ raw: summary, sha: "fixture" }]) };
  const snapshots = Object.entries(docs).map(([slug, raw]) => ({ ...scoreEmulator(slug, raw, "1.0.0"), startTime: RUN_START, sha: "fixture" }));
  return { summary, conformance: buildModel(snapshots, overlay) };
}

test("the suite rates a region holding an unanswered test with it as a fail", () => {
  const { summary } = endToEnd();
  const t = summary.targets[FIXTURE.unanswered];
  assert.equal(t.regions[REGION].indeterminate, 1);
  assert.equal(t.regions[REGION].rate, 80);
});

test("a row with an unanswered test is graded, with its figures and its region cohort", () => {
  const { conformance } = endToEnd();
  const row = conformance.latest.standings.find((r) => r.slug === FIXTURE.unanswered);
  assert.equal(row.hasRegions, true, "the overlay must have been applied at all");
  assert.notEqual(gradeForRow(row).letter, null);
  assert.equal(row.divergence, "20.0%");
  assert.equal(row.coverage, "100.0%");
  assert.notEqual(gradeLineOf(row), "not scored");
  assert.match(regionClauseOf(row), /regions?/, "a graded row states its cohort");
});

test("a row with an unanswered test sorts by its figures, below a row with fewer fails", () => {
  const { conformance } = endToEnd();
  const order = conformance.latest.standings.filter((r) => !r.synthesised).map((r) => r.slug);
  assert.deepEqual(order, [FIXTURE.lettered, FIXTURE.unanswered]);
});

test("the JSON endpoints grade a row with an unanswered test, with its cohort and no NaN", () => {
  const { conformance } = endToEnd();
  const site = { url: "https://example.test", description: "d", dataAttribution: "a" };
  const latest = buildLatest(conformance, site);
  const runs = buildRuns(conformance, site);
  const inLatest = latest.targets.find((t) => t.slug === FIXTURE.unanswered);
  const inRuns = runs.runs[0].targets.find((t) => t.slug === FIXTURE.unanswered);
  assert.notEqual(inLatest.grade.letter, null);
  for (const region of [inLatest.region, inRuns.region]) {
    assert.notEqual(region.kind, "none");
    assert.ok(region.cohortSize > 0);
    assert.ok(region.headline);
  }
  assert.ok(inLatest.regions.every((r) => r.rate === 80), "every region rates the unanswered test as a fail");
  assert.doesNotMatch(JSON.stringify([latest, runs]), /NaN/);
});
