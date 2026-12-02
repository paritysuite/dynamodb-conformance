import { test } from "node:test";
import assert from "node:assert/strict";

import { SCENARIOS } from "../fixtures/not-scored-models.mjs";
import { findingsOf, unansweredOf } from "./findings.mjs";
import { failCountLine, notScoredKind, notScoredScope, notScoredShort, notScoredStatement, reasonCounts, reasonWords, unansweredByArea } from "./unanswered.mjs";
import { axesOf } from "./scoring.mjs";

// A row shaped like a board row: its counts and the figures axesOf gives them.
const row = (passed, failed, skipped, indeterminate) => {
  const counts = { passed, failed, skipped, indeterminate, count: passed + failed + skipped + indeterminate };
  const { divergence, coverage } = axesOf(counts);
  return { ...counts, divergenceValue: divergence, coverageValue: coverage };
};
const records = (byReason) => Object.entries(byReason).flatMap(([reason, n]) => Array.from({ length: n }, () => ({ reason })));

// A test that got no answer counts as a fail, so a row with some is scored and
// makes no not-scored statement: it says how its fails divide instead.
test("a row with some tests unanswered is scored, and says how its fails divide", () => {
  const r = row(437, 710, 121, 410);
  assert.equal(notScoredKind(r), null);
  assert.equal(notScoredStatement(r), null);
  assert.equal(notScoredShort(r), null);
  assert.equal(notScoredScope({ ...r, display: "X" }), null);
  assert.equal(failCountLine(r), "1,120 fails in all: 710 wrong answers and 410 that got no answer.");
  assert.equal(failCountLine(row(1500, 0, 119, 1)), "1 fail in all: 0 wrong answers and 1 that got no answer.");
  assert.equal(failCountLine(row(1500, 1, 119, 1)), "2 fails in all: 1 wrong answer and 1 that got no answer.");
  // Nothing to divide on a row with no unanswered test, or one not scored.
  assert.equal(failCountLine(row(90, 10, 0, 0)), null);
  assert.equal(failCountLine(row(0, 0, 0, 9)), null);
});

test("one unanswered test of one is the whole run, and a row implementing none says so", () => {
  const one = row(0, 0, 0, 1);
  assert.equal(notScoredStatement(one).text, "Not scored: the run got no answer, so the suite gives no letter or figures for it.", "one test of one is the whole run");
  const lone = { passed: 0, failed: 0, skipped: 1, indeterminate: 0, count: 1, divergenceValue: null, coverageValue: 0 };
  assert.equal(notScoredStatement(lone).text, "Not scored: it implements none of the suite's 1 test.");
});

test("the reasons are counted only when the records account for every unanswered test", () => {
  const r = row(10, 0, 0, 3);
  assert.equal(reasonCounts(r, records({ transport: 2 })), null, "two records for three tests says nothing about the third");
  assert.deepEqual(reasonCounts(r, records({ transport: 2, "import-timeout": 1 })).map((x) => [x.reason, x.count]), [["transport", 2], ["import-timeout", 1]]);
});

test("a reason with no words is named neutrally, never printed as its code", () => {
  assert.equal(reasonWords("http-5xx"), "another reason");
  assert.equal(reasonWords(null), "another reason");
  assert.equal(reasonWords("throttle-exhausted"), "throttling that outlasted the retries");
  const counted = reasonCounts(row(10, 0, 0, 3), records({ transport: 1, "http-5xx": 1, "disk-on-fire": 1 }));
  assert.deepEqual(counted.map((x) => [x.words, x.count]), [["another reason", 2], ["a transport failure or 5xx", 1]], "two unworded codes are one reason to a reader");
});

test("a row that implements none of the suite says so, in place of its dashes", () => {
  const none = { display: "Zed", passed: 0, failed: 0, skipped: 1678, unsupported: 1678, indeterminate: 0, count: 1678, divergenceValue: null, coverageValue: 0 };
  const s = notScoredStatement(none);
  assert.equal(s.text, "Not scored: it implements none of the suite's 1,678 tests.");
  assert.doesNotMatch(s.html, /<a /, "nothing here went unanswered, so nothing links to that rule");
  assert.equal(notScoredShort(none).text, "implements none of 1,678 tests");
  assert.equal(notScoredScope(none), "Zed implements none of the suite's 1,678 tests.");
});

test("a not-scored row's scope note says why it has no score", () => {
  const run = { display: "Run", passed: 0, failed: 0, skipped: 0, indeterminate: 9, count: 9, divergenceValue: null, coverageValue: null };
  assert.equal(notScoredScope(run), "Run's run got no answer, so none of its tests counted.");
  assert.doesNotMatch(notScoredScope(run), /\d/, "a run that got no answer has no figures to give");
  assert.equal(notScoredScope(row(90, 10, 0, 0)), null);
});

test("a run that got no answer says so, with no count and no reason", () => {
  const r = { passed: 0, failed: 0, skipped: 0, indeterminate: 1678, count: 1678, divergenceValue: null, coverageValue: null };
  assert.equal(notScoredStatement(r).text, "Not scored: the run got no answer, so the suite gives no letter or figures for it.");
  assert.equal(notScoredShort(r).text, "the run got no answer");
  const empty = { passed: 0, failed: 0, skipped: 0, indeterminate: 0, count: 0, divergenceValue: null, coverageValue: null };
  assert.equal(notScoredStatement(empty).text, "Not scored: the run got no answer, so the suite gives no letter or figures for it.");
});

test("a scored row has no statement", () => {
  assert.equal(notScoredStatement(row(90, 10, 0, 0)), null);
  assert.equal(notScoredShort(row(90, 10, 0, 0)), null);
});

// From the pipeline: the tests that got no answer are listed with their
// reasons, apart from the findings, and the two lists never share a test. The
// findings were read from the raw status, which an unanswered test also
// records as "failed", so a page once listed every one of them as a
// divergence. The line above the lists counts what they hold, and the two add
// up to the fails the row's divergence counts.
for (const s of SCENARIOS) {
  test(`unanswered tests are listed apart from the findings, and the two add up to the row's fails (${s.name})`, () => {
    const { model } = s.build();
    let checked = 0;
    for (const slug of s.notScored) {
      const pt = model.perTarget[slug];
      assert.equal(pt.runUnanswered, true, `${slug}: not scored at run level`);
      assert.deepEqual(pt.unanswered, [], `${slug}: a run with no answer lists no test, having no marker on any`);
    }
    for (const slug of s.unanswered) {
      const pt = model.perTarget[slug];
      const current = pt.current;
      checked++;
      assert.equal(pt.unanswered.length, current.indeterminate, `${slug}: one record per unanswered test`);
      for (const u of pt.unanswered) assert.ok(u.reason, `${slug}: ${u.fullName} carries a reason`);
      const ids = new Set(pt.findings.map((f) => `${f.file}\0${f.fullName}`));
      for (const u of pt.unanswered) assert.ok(!ids.has(`${u.file}\0${u.fullName}`), `${slug}: ${u.fullName} is not also a finding`);
      const failed = pt.breakdown.reduce((n, a) => n + a.failed, 0);
      assert.equal(pt.findings.length, failed, `${slug}: the findings are the failures and nothing else`);
      assert.equal(unansweredByArea(pt.unanswered).reduce((n, a) => n + a.tests.length, 0), pt.unanswered.length);
      // The row is scored, and its divergence counts both lists.
      assert.equal(notScoredStatement(current), null, `${slug}: no not-scored statement`);
      assert.equal(current.failed, pt.findings.length, `${slug}: the row's wrong answers are its findings`);
      assert.ok(Math.abs(current.divergenceValue - ((pt.findings.length + pt.unanswered.length) / current.count) * 100) < 1e-9, `${slug}: divergence counts both lists`);
      const all = (pt.findings.length + pt.unanswered.length).toLocaleString("en-GB");
      assert.ok(failCountLine(current).startsWith(`${all} fail`), `${slug}: "${failCountLine(current)}"`);
    }
    if (s.unanswered.length) assert.ok(checked > 0, `${s.name}: ${checked} rows checked`);
  });
}

test("findingsOf and unansweredOf split a results file by verdict, not by status", () => {
  const ar = (title, status, meta) => ({ title, fullName: title, status, failureMessages: [], ...(meta ? { meta } : {}) });
  const raw = {
    testResults: [
      {
        name: "/ci/tests/tier1/putItem/basic.test.ts",
        assertionResults: [
          ar("fails", "failed"),
          ar("no answer", "failed", { indeterminate: { reason: "transport", at: "test" } }),
          ar("passes", "passed"),
        ],
      },
    ],
  };
  assert.deepEqual(findingsOf(raw).map((f) => f.fullName), ["fails"]);
  const u = unansweredOf(raw);
  assert.deepEqual(u.map((f) => [f.fullName, f.reason]), [["no answer", "transport"]]);
});

test("a test that got no answer on its re-run too says so, and one that never was re-run does not", () => {
  const ar = (title, meta) => ({ title, fullName: title, status: "failed", failureMessages: [], meta });
  const raw = {
    testResults: [
      {
        name: "/ci/tests/tier1/putItem/basic.test.ts",
        assertionResults: [
          ar("twice", { indeterminate: { reason: "throttle-exhausted", at: "test" }, rerun: { firstReason: "transport" } }),
          ar("once", { indeterminate: { reason: "transport", at: "test" } }),
        ],
      },
    ],
  };
  const u = unansweredOf(raw);
  assert.deepEqual(u.map((f) => [f.fullName, f.reason, f.noAnswerTwice]), [
    ["twice", "throttle-exhausted", true],
    ["once", "transport", undefined],
  ]);
  const listed = unansweredByArea(u)[0].tests;
  assert.deepEqual(listed.map((t) => [t.fullName, t.reasonWords, t.attemptWords]), [
    ["twice", "throttling that outlasted the retries", "no answer on both attempts"],
    ["once", "a transport failure or 5xx", null],
  ]);
});
