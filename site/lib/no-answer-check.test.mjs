import test from "node:test";
import assert from "node:assert/strict";

import { failCountSweep, methodChangeSweep, noAnswerListIn, noAnswerListSweep, notScoredSweep, runLevelSweep, unansweredFixtureChecks } from "./no-answer-check.mjs";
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

test("the method-change sweep wants the notice on the first run's boards under the current criteria, and no row label anywhere", () => {
  // Newest first, as runs.json lists them: the newer run is the first under
  // the current criteria, so its board and the home board want the notice.
  const runs = [
    { id: "new", date: "2026-12-05", targets: [{ slug: "a", movement: { methodChange: { version: 2 } } }] },
    { id: "old", date: "2026-11-29", targets: [{ slug: "a", movement: null }] },
  ];
  const notice = `<p data-method-notice>Grading criteria version 2 took effect with this run.</p>`;
  const label = `<span data-method-change>method changed</span>`;
  const pages = {
    "/index.html": notice,
    "/runs/new/index.html": notice,
    "/runs/old/index.html": "<ul></ul>",
    "/targets/a/index.html": "<table></table>",
    "/targets/a/new/index.html": "<p></p>",
    "/targets/a/old/index.html": "<p></p>",
  };
  const right = methodChangeSweep(lookup(pages), runs);
  assert.equal(right.ok, true, right.detail);
  assert.equal(right.note, "3 boards, 2 wanting the notice; 3 target pages");
  const missing = methodChangeSweep(lookup({ ...pages, "/index.html": "<ul></ul>" }), runs);
  assert.equal(missing.ok, false);
  assert.match(missing.detail, /home board: notice false, wanted true/);
  const stray = methodChangeSweep(lookup({ ...pages, "/runs/old/index.html": notice }), runs);
  assert.match(stray.detail, /\/runs\/old: notice true, wanted false/);
  const onRow = methodChangeSweep(lookup({ ...pages, "/runs/new/index.html": notice + label }), runs);
  assert.match(onRow.detail, /\/runs\/new: 1 row label/);
  const onChip = methodChangeSweep(lookup({ ...pages, "/index.html": notice + `<span data-method-mover>· method changed</span>` }), runs);
  assert.match(onChip.detail, /home board: 1 row label/);
  // A history where no run crosses the date wants no notice on any board.
  const before = runs.map((r) => ({ ...r, date: r.id === "new" ? "2026-11-30" : r.date }));
  assert.equal(methodChangeSweep(lookup({ ...pages, "/index.html": "<ul></ul>", "/runs/new/index.html": "<ul></ul>" }), before).ok, true);
  assert.equal(methodChangeSweep(lookup(pages), before).ok, false, "a notice on a run that crossed nothing");
  const onTarget = methodChangeSweep(lookup({ ...pages, "/targets/a/index.html": label }), runs);
  assert.match(onTarget.detail, /\/targets\/a\/index.html: 1 row label/);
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
  assert.equal(results.length, 5);
  const byLabel = Object.fromEntries(results.map((r) => [r.label, r.ok]));
  assert.equal(byLabel["the fixture page lists the tests that got no answer that its endpoint row publishes, with the same reasons"], false);
  assert.equal(byLabel["a run with tests that got no answer keeps its letter and lists both kinds of fail, in counts that add up to the endpoint's"], false);
  assert.equal(byLabel["a run that got no answer at all stays not scored, with a grey chip and no fail count"], false);
  assert.equal(byLabel["a movement across the criteria version's date carries no label on its row, since the board says it once above"], false);
  // The baseline half reads the endpoint alone: right on the fixture's data,
  // wrong once its row reads any divergence.
  assert.equal(byLabel["real DynamoDB reads no divergence and full coverage, with no test unanswered"], true);
  const drifted = { ...una, baselineEndpoint: { ...una.baselineEndpoint, divergence: { pct: "0.1%", value: 0.1 } } };
  assert.equal(unansweredFixtureChecks(drifted, "")[3].ok, false);
});

test("the graded fixture row's scan for not scored, NaN and undefined skips the test names its two lists quote", async () => {
  const una = await unansweredFixture();
  const scanned = (body) => unansweredFixtureChecks(una, `<section data-case="graded">${body}</section>`)[1].detail;
  const lists = `<h2 id="findings">Where it falls short</h2><span>number format rejects "NaN"</span><h2 id="unanswered">Tests that got no answer</h2><span>rejects undefined</span>`;
  assert.doesNotMatch(scanned(`<p>B</p>${lists}`), /reads not scored, NaN or undefined/);
  assert.match(scanned(`<p>NaN%</p>${lists}`), /reads not scored, NaN or undefined/);
  assert.match(scanned(`${lists}<h2>After</h2><p>not scored</p>`), /reads not scored, NaN or undefined/);
});

// The list a page prints, read back against the endpoint's records: the
// operation, file, name as printed, reason in words and second attempt.
test("the no-answer list sweep reads each listed test against the endpoint's records", () => {
  const item = (file, name, words) =>
    `<li data-no-answer-test="${file}" class="flex"><span aria-hidden="true"></span><span class="min-w-0">\n<span>${name}</span>\n<span class="ml-2 text-xs text-zinc-500">(${words})</span></span></li>`;
  const page = (items) =>
    `<h2 id="unanswered">Tests that got no answer</h2><ul><li><details><summary><span class="font-mono text-sm text-zinc-900">putItem</span></summary><ul>${items.join("")}</ul></details></li></ul><h2>Next</h2>`;
  const u = (test, reason, words, twice = false) => ({ test, file: "tests/tier1/putItem/basic.test.ts", line: null, area: "tier1/putItem", tier: "tier1", reason, reasonWords: words, noAnswerTwice: twice });
  const t = { slug: "a", baseline: false, unanswered: [u("Put — it's <big>", "transport", "a transport failure or 5xx"), u("again", "throttle-exhausted", "throttling that outlasted the retries", true)] };
  const right = page([
    item(t.unanswered[1].file, "again", "throttling that outlasted the retries, no answer on both attempts"),
    item(t.unanswered[0].file, "Put - it&#39;s &lt;big&gt;", "a transport failure or 5xx"),
  ]);
  assert.equal(noAnswerListIn(right).length, 2);
  const good = noAnswerListSweep(lookup({ "/targets/a/index.html": right }), [t]);
  assert.equal(good.ok, true, good.detail);
  assert.equal(good.note, "1 pages, 2 tests compared");
  const once = page([item(t.unanswered[1].file, "again", "throttling that outlasted the retries"), item(t.unanswered[0].file, "Put - it&#39;s &lt;big&gt;", "a transport failure or 5xx")]);
  const bad = noAnswerListSweep(lookup({ "/targets/a/index.html": once }), [t]);
  assert.equal(bad.ok, false, "the second attempt is part of what is compared");
  const short = noAnswerListSweep(lookup({ "/targets/a/index.html": page([item(t.unanswered[1].file, "again", "x")]) }), [t]);
  assert.match(short.detail, /a: lists 1, endpoint 2/);
  const stray = noAnswerListSweep(lookup({ "/targets/a/index.html": right }), [{ ...t, unanswered: [] }]);
  assert.equal(stray.ok, false, "a page listing tests its row does not publish");
});
