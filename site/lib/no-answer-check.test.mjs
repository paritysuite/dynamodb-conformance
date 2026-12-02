import test from "node:test";
import assert from "node:assert/strict";

import { failCountSweep, methodChangeSweep, notScoredSweep, runLevelSweep, unansweredFixtureChecks } from "./no-answer-check.mjs";
import unansweredFixture from "../fixtures/board/_data/unanswered.js";

// The build check's sweeps for tests that got no answer, each held to a page
// that is right and one that is broken, so none passes on everything. The
// built pages themselves are read by scripts/check-build.mjs.

const counts = (passed, failed, skipped, indeterminate) => ({ passed, failed, skipped, indeterminate, total: passed + failed + skipped + indeterminate });
const lettered = (slug, c) => ({ slug, display: slug, baseline: false, grade: { letter: "B" }, counts: c, tiers: {}, areas: [], capabilities: [] });
const lookup = (pages) => (path) => pages[path] ?? null;

test("the fail-count sweep reads the line against the endpoint and both lists", () => {
  const t = lettered("a", counts(5, 2, 0, 1));
  const page = (line) =>
    `<p data-fail-count="a">${line}</p><h2 id="findings">Where it falls short</h2><span>2 diverging</span><h2 id="unanswered">Tests that got no answer</h2><span>1 got no answer</span>`;
  const right = failCountSweep(lookup({ "/targets/a/index.html": page("3 fails in all: 2 wrong answers and 1 that got no answer.") }), [t], []);
  assert.equal(right.ok, true, right.detail);
  assert.equal(right.note, "1 pages, 1 with a fail-count line");
  const wrong = failCountSweep(lookup({ "/targets/a/index.html": page("4 fails in all: 3 wrong answers and 1 that got no answer.") }), [t], []);
  assert.equal(wrong.ok, false);
  assert.match(wrong.detail, /says 3 wrong, endpoint 2/);
  const run = { id: "r", targets: [lettered("b", counts(5, 2, 0, 0))] };
  const stray = failCountSweep(lookup({ "/targets/b/r/index.html": `<p data-fail-count="b">2 fails in all: 2 wrong answers and 0 that got no answer.</p>` }), [], [run]);
  assert.equal(stray.ok, false, "a row with nothing unanswered states no line");
});

test("the method-change sweep counts the labels on each run's board against runs.json", () => {
  const runs = [{ id: "r", targets: [{ movement: { methodChange: { version: 2 } } }, { movement: null }] }];
  const label = `<span data-method-change>method changed</span>`;
  assert.equal(methodChangeSweep(lookup({ "/runs/r/index.html": label }), runs).ok, true);
  const missing = methodChangeSweep(lookup({ "/runs/r/index.html": "<ul></ul>" }), runs);
  assert.equal(missing.ok, false);
  assert.match(missing.detail, /r: 0 labelled, endpoint 1/);
  assert.equal(methodChangeSweep(lookup({ "/runs/r/index.html": label + label }), runs).ok, false);
});

test("the run-level sweep wants the not-scored line on every operation of a run with no answer, and on no other run", () => {
  const silent = { ...lettered("a", counts(0, 0, 0, 4)), grade: { letter: null }, areas: [{}], capabilities: [{}] };
  const scored = lettered("b", counts(3, 1, 0, 0));
  const line = `<span class="sr-only">Query: not scored, because the run got no answer</span>`;
  const findings = "<p>None to list, because this target's latest run got no answer.</p>";
  const pages = { "/targets/a/index.html": line + line + findings, "/targets/b/index.html": "<p>1 diverging</p>" };
  assert.equal(runLevelSweep(lookup(pages), [silent, scored]).ok, true);
  const wrong = runLevelSweep(lookup({ ...pages, "/targets/b/index.html": line }), [silent, scored]);
  assert.equal(wrong.ok, false);
  assert.match(wrong.detail, /b \(expected false, 1 lines/);
});

test("the not-scored sweep refuses a statement on a scored row and wants one on a row with no answer", () => {
  const silent = { ...lettered("a", counts(0, 0, 0, 4)), grade: { letter: null } };
  const scored = lettered("b", counts(3, 1, 0, 0));
  const statement = `<p data-not-scored="a">Not scored: the run got no answer, so the suite gives no letter or figures for it.</p>`;
  const runs = [{ id: "r", targets: [scored] }];
  const pages = { "/targets/a/index.html": statement, "/targets/b/index.html": "<p></p>", "/targets/b/r/index.html": "<p></p>" };
  const html = { boardHtml: "", directoryHtml: "" };
  const right = notScoredSweep(lookup(pages), [silent, scored], runs, html);
  assert.equal(right.ok, true, right.detail);
  assert.equal(right.note, "2 pages, 1 expected to state why they are not scored; 1 run pages, 0 expected");
  const stray = notScoredSweep(lookup({ ...pages, "/targets/b/r/index.html": `<p data-not-scored="b">Not scored: whatever.</p>` }), [silent, scored], runs, html);
  assert.equal(stray.ok, false);
  assert.match(stray.detail, /\/targets\/b\/r: states a not-scored sentence for a row that is scored/);
  assert.equal(notScoredSweep(lookup({ ...pages, "/targets/a/index.html": "<p></p>" }), [silent, scored], runs, html).ok, false);
});

test("the fixture checks fail a page that does not show the fixture's rows", async () => {
  const una = await unansweredFixture();
  const results = unansweredFixtureChecks(una, "<main></main>");
  assert.equal(results.length, 4);
  const byLabel = Object.fromEntries(results.map((r) => [r.label, r.ok]));
  assert.equal(byLabel["a run with tests that got no answer keeps its letter and lists both kinds of fail, in counts that add up to the endpoint's"], false);
  assert.equal(byLabel["a run that got no answer at all stays not scored, with a grey chip and no fail count"], false);
  assert.equal(byLabel["a movement across the criteria version's date says the method changed, and a row without one does not"], false);
  // The baseline half reads the endpoint alone: right on the fixture's data,
  // wrong once its row reads any divergence.
  assert.equal(byLabel["real DynamoDB reads no divergence and full coverage, with no test unanswered"], true);
  const drifted = { ...una, baselineEndpoint: { ...una.baselineEndpoint, divergence: { pct: "0.1%", value: 0.1 } } };
  assert.equal(unansweredFixtureChecks(drifted, "")[2].ok, false);
});
