import test from "node:test";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

import { probeFaultClause, probeFaultPageProblems, probeFaultSkipsOf } from "./probe-faults.mjs";
import { probeFaultModel } from "../fixtures/not-scored-models.mjs";
import { buildLatest, buildRuns } from "./dataset.mjs";

// Skips whose capability probe the target crashed on, from raw Vitest JSON
// carrying the marker through the publish's own steps to the rows the pages
// and the endpoints read.

const site = { url: "https://example.test", description: "", dataAttribution: "" };

test("the clause names the count, and says nothing for a row without any", () => {
  assert.equal(probeFaultClause({ skippedOnFault: 1 }), "1 skipped because the target crashed on its probe");
  assert.equal(probeFaultClause({ skippedOnFault: 1234 }), "1,234 skipped because the target crashed on its probe");
  for (const row of [{ skippedOnFault: 0 }, {}, null, undefined, { skippedOnFault: "3" }, { skippedOnFault: -1 }]) {
    assert.equal(probeFaultClause(row), "", JSON.stringify(row));
    assert.equal(probeFaultSkipsOf(row), 0, JSON.stringify(row));
  }
});

test("a run whose probe crashed carries the count to its row, its run point and the endpoints", () => {
  const { model, summary, slug, clean, marked } = probeFaultModel();
  assert.ok(marked >= 2, `the fixture marked ${marked} tests`);

  const pt = model.perTarget[slug];
  assert.equal(pt.current.skippedOnFault, marked, "the board row");
  assert.equal(pt.series.at(-1).skippedOnFault, marked, "the latest run point");
  assert.ok(pt.current.skipped >= marked, "they are counted among the skips");

  const latest = buildLatest(model, site).targets;
  assert.equal(latest.find((t) => t.slug === slug).counts.skippedOnFault, marked, "latest.json");
  const runs = buildRuns(model, site).runs;
  assert.equal(runs.at(-1).targets.find((t) => t.slug === slug).counts.skippedOnFault, marked, "runs.json");

  // The suite's own artefact carries it in every region, and in the tier.
  for (const [region, r] of Object.entries(summary.targets[slug].regions)) {
    assert.equal(r.skippedOnFault, marked, region);
    assert.equal(r.tiers.tier2.sf, marked, `${region} tier 2`);
  }

  // A row without any publishes zero and has no clause.
  assert.equal(model.perTarget[clean].current.skippedOnFault, 0);
  assert.equal(latest.find((t) => t.slug === clean).counts.skippedOnFault, 0);
  assert.equal(probeFaultClause(model.perTarget[clean].current), "");
  assert.ok(!("skippedOnFault" in summary.targets[clean].regions[Object.keys(summary.targets[clean].regions)[0]]));
});

test("the build check reads the note off a page and holds it to the endpoint", () => {
  const page = (n) => `<p>91.0% covered · 40 unsupported<span data-probe-fault-skips="${n}"><span> · </span><span>${probeFaultClause({ skippedOnFault: n })}</span></span></p>`;
  assert.deepEqual(probeFaultPageProblems(page(12), 12), []);
  assert.deepEqual(probeFaultPageProblems("<p>91.0% covered</p>", 0), []);
  assert.deepEqual(probeFaultPageProblems(page(12), 0), ["shows 1 note(s) for a row with none"]);
  // A note rendered for a row with none, which is what a template that lost
  // its condition would produce.
  assert.deepEqual(probeFaultPageProblems(page(0), 0), ["shows 1 note(s) for a row with none"]);
  assert.deepEqual(probeFaultPageProblems("<p>91.0% covered</p>", 12), ["shows 0 note(s), wanted 1 for 12"]);
  assert.deepEqual(probeFaultPageProblems(page(11), 12), ["count 11, endpoint 12", 'reads "11 skipped because the target crashed on its probe", wanted "12 skipped because the target crashed on its probe"']);
});

// The pages render the note through the component, inside the coverage line,
// for the row the line is about. The built-page check reads it on every page,
// but the committed data may hold no run with such skips, so a page that lost
// the component would still pass there; this holds the wiring itself.
test("the target and per-run pages put the note in their coverage line", () => {
  const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
  const lineWith = (src, words) => src.split("\n").find((l) => l.includes(words)) ?? "";
  assert.match(lineWith(read("../src/targets/target.webc"), "of the suite implemented"), /<probe-fault-note :row="\$data\.target\.current"><\/probe-fault-note>/);
  assert.match(lineWith(read("../src/targets/run.webc"), "covered<span"), /<probe-fault-note :row="\$data\.point"><\/probe-fault-note>/);
});
