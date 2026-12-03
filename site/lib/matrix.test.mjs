import { test } from "node:test";
import assert from "node:assert/strict";

// The per-operation table is the most detailed set of figures on a target page,
// so it is the last place a correctness percentage could have survived the
// conversion and read as though the target were improving while its headline
// said the opposite.
test("renderTargetOperations reports each area as divergence with coverage beside it", async () => {
  const { renderTargetOperations } = await import("./matrix.mjs");
  const areas = [
    { key: "tier1/getItem", tier: "tier1", group: "getItem", passed: 40, failed: 0, skipped: 0, total: 40, state: "supported" },
    { key: "tier1/createTable", tier: "tier1", group: "createTable", passed: 23, failed: 7, skipped: 0, total: 30, state: "partial" },
    { key: "tier2/transactions", tier: "tier2", group: "transactions", passed: 0, failed: 62, skipped: 0, total: 62, state: "failing" },
    { key: "tier2/streams", tier: "tier2", group: "streams", passed: 0, failed: 0, skipped: 18, total: 18, state: "unsupported" },
  ];
  const html = renderTargetOperations(areas);
  assert.match(html, /Tier 1 - Core/);
  assert.match(html, /Tier 2 - Complete/);
  assert.match(html, /getItem/);
  assert.match(html, /0\.0%/); // getItem diverges nowhere
  assert.match(html, /23\.3%/); // createTable: 7 of 30, not the 76.7% it read as correctness
  assert.match(html, /100\.0%/); // transactions diverges on all of them
  assert.match(html, /n\/a/); // streams: nothing implemented, so no divergence to report
  assert.match(html, /18 skip/);
  // Counts are fails over the operation's whole size, matching the figure.
  assert.match(html, /7\/30/);
});

// An operation a target declines has no divergence, and its coverage is what
// says so. Reporting 0.0% there would read as flawless.
test("renderTargetOperations gives an unimplemented operation no divergence and zero coverage", async () => {
  const { renderTargetOperations } = await import("./matrix.mjs");
  const html = await renderTargetOperations([
    { key: "tier2/streams", tier: "tier2", group: "streams", passed: 0, failed: 0, skipped: 18, total: 18, state: "unsupported" },
  ]);
  assert.match(html, /n\/a/);
  assert.match(html, /0\.0%/);
  assert.doesNotMatch(html, /100\.0%/);
});

// An unanswered test counts as a fail, so an area holding some beside passes
// and fails is graded with them in its fail count, and says how many there
// were. The state is areaState's, which counts them as fails too.
const ANSWERED_RUN = { count: 1000, indeterminate: 4 };
test("renderTargetOperations counts an unanswered test as a fail and says so", async () => {
  const { renderTargetOperations } = await import("./matrix.mjs");
  const { areaState } = await import("./scoring.mjs");
  const area = (group, c) => ({ key: `tier1/${group}`, tier: "tier1", group, ...c, total: c.passed + c.failed + c.skipped + c.indeterminate, state: areaState(c) });
  const html = renderTargetOperations([
    area("putItem", { passed: 56, failed: 73, skipped: 0, indeterminate: 1 }),
    area("getItem", { passed: 30, failed: 5, skipped: 2, indeterminate: 3 }),
  ], ANSWERED_RUN);
  const figures = [...html.matchAll(/w-14 text-right font-mono[^"]*">([^<]*)</g)].map((m) => m[1]);
  // getItem: 8 of 40 wrong, 38 of 40 implemented; putItem: 74 of 130, all implemented.
  assert.deepEqual(figures, ["20.0%", "95.0%", "56.9%", "100.0%"]);
  assert.match(html, /putItem: partially supported, diverges on 56\.9% of it, covers 100\.0%, counting 1 test that got no answer as a fail \(56 pass, 73 fail, 1 no answer\)/);
  assert.match(html, /getItem: partially supported, diverges on 20\.0% of it, covers 95\.0%, counting 3 tests that got no answer as fails \(30 pass, 5 fail, 2 skip, 3 no answer\)/);
  assert.match(html, />74\/130</, "the tally counts the unanswered test among the fails");
  assert.doesNotMatch(html, /not scored|aria-hidden="true">\?<|implements none|n\/a|NaN/);
});

// An unanswered test can never leave an area reading better than a wrong answer
// would: the figures and the mark are the same either way.
test("renderTargetOperations reads an unanswered test no better than a wrong answer", async () => {
  const { renderTargetOperations } = await import("./matrix.mjs");
  const { areaState } = await import("./scoring.mjs");
  const render = (c) => {
    const a = { key: "tier1/query", tier: "tier1", group: "query", ...c, total: c.passed + c.failed + c.skipped + c.indeterminate };
    const html = renderTargetOperations([{ ...a, state: areaState(a) }], ANSWERED_RUN);
    return { mark: html.match(/aria-hidden="true">([^<]*)</)[1], figures: [...html.matchAll(/w-14 text-right font-mono[^"]*">([^<]*)</g)].map((m) => m[1]) };
  };
  for (const [answered, unanswered] of [
    [{ passed: 1, failed: 1, skipped: 0, indeterminate: 0 }, { passed: 1, failed: 0, skipped: 0, indeterminate: 1 }],
    [{ passed: 0, failed: 2, skipped: 3, indeterminate: 0 }, { passed: 0, failed: 1, skipped: 3, indeterminate: 1 }],
  ]) {
    assert.deepEqual(render(unanswered), render(answered), JSON.stringify(unanswered));
  }
});

// An area where nothing was answered, inside a run answered elsewhere, is all
// wrong: it keeps the `unanswered` state but its figures count against it, and
// it never shows the run-level "?" mark.
test("renderTargetOperations grades an area with nothing answered as all wrong", async () => {
  const { renderTargetOperations } = await import("./matrix.mjs");
  const html = renderTargetOperations([
    { key: "tier1/query", tier: "tier1", group: "query", passed: 0, failed: 0, skipped: 0, indeterminate: 4, total: 4, state: "unanswered" },
  ], ANSWERED_RUN);
  const figures = [...html.matchAll(/w-14 text-right font-mono[^"]*">([^<]*)</g)].map((m) => m[1]);
  assert.deepEqual(figures, ["100.0%", "100.0%"]);
  assert.match(html, /query: no answer, diverges on 100\.0% of it, covers 100\.0%, counting 4 tests that got no answer as fails \(4 no answer\)/);
  assert.doesNotMatch(html, /aria-hidden="true">\?</);
  // The same area in a run that got no answer at all is not scored.
  const runLevel = renderTargetOperations([
    { key: "tier1/query", tier: "tier1", group: "query", passed: 0, failed: 0, skipped: 0, indeterminate: 4, total: 4, state: "unanswered", runUnanswered: true },
  ], { count: 4, indeterminate: 4 });
  assert.match(runLevel, /aria-hidden="true">\?</);
  assert.match(runLevel, /query: not scored, because the run got no answer/);
});

// A run that got no answer at all has no test of its own to count, so each
// operation says the run got no answer, with no counts and no figures. Read
// from the board a run-level refusal really produces, not hand-made areas.
test("renderTargetOperations says each operation of a run that got no answer is not scored", async () => {
  const { renderTargetOperations } = await import("./matrix.mjs");
  const { SCENARIOS } = await import("../fixtures/not-scored-models.mjs");
  const scenario = SCENARIOS.find((s) => s.name === "an existing project not scored at run level");
  const [slug] = scenario.notScored;
  const { areas } = scenario.build().model.perTarget[slug];
  assert.ok(areas.length > 0);
  const html = renderTargetOperations(areas);
  const lines = [...html.matchAll(/sr-only">([^<]*)</g)].map((m) => m[1]);
  assert.equal(lines.length, areas.length, `${lines.length} lines for ${areas.length} areas`);
  for (const a of areas) assert.ok(lines.includes(`${a.group}: not scored, because the run got no answer`), a.group);
  const figures = [...html.matchAll(/w-14 text-right font-mono[^"]*">([^<]*)</g)].map((m) => m[1]);
  assert.deepEqual([...new Set(figures)], ["-"], "every divergence and coverage reads -");
  assert.equal([...html.matchAll(/aria-hidden="true">\?</g)].length, areas.length, "every operation shows the neutral mark");
  assert.doesNotMatch(html, /\d+ (pass|fail|skip)\b|✓|✗|◑|supported|failing|\d+\/\d+/, "no count or state survives");
});

test("renderTargetOperations is empty when a target has no areas", async () => {
  const { renderTargetOperations } = await import("./matrix.mjs");
  assert.equal(renderTargetOperations([]), "");
});
