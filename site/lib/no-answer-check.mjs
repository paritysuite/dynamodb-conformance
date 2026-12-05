// What the build check holds the built pages to for tests that got no answer:
// the line that says how a lettered row's fails divide, the method-change
// notice above a board, and the fixture page that renders a run with
// unanswered tests beside one that got no answer at all.
//
// Each function takes page HTML and endpoint rows and returns the check's
// result as { ok, label, detail, note }, where `note` is the count line the
// build check prints under it. scripts/check-build.mjs reads the pages and
// reports what comes back.

import { tidyDashes } from "./findings.mjs";
import { BOTH_ATTEMPTS } from "./unanswered.mjs";
import { methodChangedBetween } from "./scoring.mjs";
import { failCountProblems, failCountsIn, kindOf, plainText, shortStates, statedIn, statementProblems, tierProblems, unansweredOf } from "./not-scored-check.mjs";

// A run that got no answer at all publishes nothing beneath its headline:
// every operation and feature reads not scored for that reason, with no
// counts, and the findings section says why it lists none. Only such a run
// says so, so a run with an answer to even one test keeps its figures.
export function runLevelSweep(pageOf, latestTargets) {
  const mismatch = [];
  let pages = 0;
  let expectedRows = 0;
  for (const t of latestTargets) {
    const html = pageOf(`/targets/${t.slug}/index.html`);
    if (html == null || t.baseline) continue;
    pages++;
    // Read from the answered counts, so the check does not lean on the field
    // that counts the unanswered ones.
    // A run that recorded no test at all is the same case, with a total of 0.
    const expected = t.counts.passed + t.counts.failed + t.counts.skipped === 0;
    if (expected) expectedRows++;
    // The spoken line, once per operation and feature; the tooltip repeats it.
    const says = (html.match(/sr-only">[^<]*: not scored, because the run got no answer</g) ?? []).length;
    const findingsLine = /None to list, because[\s\S]{0,200}?latest run got no answer/.test(html);
    const counted = /\d+ diverging|\d+ not attempted|\(\d[\d,]* (?:pass|fail|skip)/.test(html);
    const ok = expected
      ? says === t.areas.length + t.capabilities.length && findingsLine && !counted
      : says === 0 && !findingsLine;
    if (!ok) mismatch.push(`${t.slug} (expected ${expected}, ${says} lines, findings line ${findingsLine}, counted ${counted})`);
  }
  return {
    ok: pages > 0 && mismatch.length === 0,
    label: "a run that got no answer publishes no operation, feature or finding beneath its headline, and only such a run",
    detail: `${pages} page(s) read; ${mismatch.join(", ")}`,
    note: `${pages} pages, ${expectedRows} expected to have got no answer`,
  };
}

// A not-scored row says why, in figures the endpoint publishes, everywhere
// it is shown. Each statement carries `data-not-scored`, so the check reads
// the element the page means rather than any sentence that matches. The
// page's sentence is compared with the endpoint; the board's cell or build
// line and the directory's entry have to state the count as a whole number;
// and a lettered row's tier bars, where it holds a test that got no answer,
// show the endpoint's figure. The same holds on every per-run page and run
// board against runs.json.
export function notScoredSweep(pageOf, latestTargets, runs, { boardHtml, directoryHtml }) {
  const mismatch = [];
  let rows = 0;
  let read = 0;
  const onBoard = (html, slug) => html.includes(`data-standing-name="${slug}"`) || html.includes(`href="/targets/${slug}"`);
  const checkRow = (t, { page, board, where }) => {
    const kind = kindOf(t);
    const problems = [];
    if (page) problems.push(...statementProblems(statedIn(page, t.slug), t));
    if (page && !kind && unansweredOf(t) > 0) problems.push(...tierProblems(page, t));
    if (board != null && onBoard(board, t.slug)) {
      const said = statedIn(board, t.slug);
      if (!kind && said.length) problems.push("board states a not-scored count for a scored row");
      if (kind && !shortStates(said, t)) problems.push(`board says ${JSON.stringify(said)}`);
    }
    if (problems.length) mismatch.push(`${where}: ${problems.join("; ")}`);
    return kind;
  };
  for (const t of latestTargets) {
    const page = pageOf(`/targets/${t.slug}/index.html`);
    if (!page || t.baseline) continue;
    read++;
    const kind = checkRow(t, { page, board: boardHtml, where: `/targets/${t.slug}` });
    if (kind) rows++;
    if (directoryHtml.includes(`id="project-${t.slug}"`)) {
      const said = statedIn(directoryHtml, t.slug);
      if (kind ? !shortStates(said, t) : said.length) mismatch.push(`directory ${t.slug} says ${JSON.stringify(said)}`);
    }
  }
  let runPagesRead = 0;
  let runRowsExpected = 0;
  for (const run of runs) {
    const runBoard = pageOf(`/runs/${run.id}/index.html`);
    for (const t of run.targets) {
      if (t.baseline || t.carried) continue;
      const page = pageOf(`/targets/${t.slug}/${run.id}/index.html`);
      if (!page) continue;
      runPagesRead++;
      if (checkRow(t, { page, board: runBoard, where: `/targets/${t.slug}/${run.id}` })) runRowsExpected++;
    }
  }
  return {
    ok: read > 0 && runPagesRead > 0 && mismatch.length === 0,
    label: "a not-scored row states why in the endpoint's own figures, on its page, its tier bars, its board row and its directory entry, for the latest run and every past one",
    detail: `${read} target page(s) and ${runPagesRead} run page(s) read; ${mismatch.slice(0, 6).join(" | ")}`,
    note: `${read} pages, ${rows} expected to state why they are not scored; ${runPagesRead} run pages, ${runRowsExpected} expected`,
  };
}

// The tests a page lists under "Tests that got no answer", one line each:
// operation, file, the name as printed and the words in brackets after it.
const decode = (s) =>
  String(s ?? "")
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
export function noAnswerListIn(html) {
  const at = html.indexOf('id="unanswered"');
  if (at < 0) return [];
  const end = html.indexOf("<h2", at + 1);
  const out = [];
  for (const block of html.slice(at, end < 0 ? undefined : end).split("<details").slice(1)) {
    const group = decode(/<span class="font-mono text-sm[^"]*">([^<]*)<\/span>/.exec(block)?.[1]);
    for (const m of block.matchAll(/<li[^>]*data-no-answer-test="([^"]*)"[^>]*>([\s\S]*?)<\/li>/g)) {
      const name = /<span class="min-w-0">\s*<span>([^<]*)<\/span>/.exec(m[2])?.[1];
      const words = /<span class="ml-2 text-xs[^"]*">\(([^<]*)\)<\/span>/.exec(m[2])?.[1];
      out.push(`${group} | ${decode(m[1])} | ${decode(name)} | ${decode(words)}`);
    }
  }
  return out;
}

// The same line for each record the endpoint publishes.
const endpointLine = (u) =>
  `${u.area.slice(u.area.indexOf("/") + 1)} | ${u.file ?? ""} | ${decode(tidyDashes(u.test))} | ${u.reasonWords}${u.noAnswerTwice ? `, ${BOTH_ATTEMPTS}` : ""}`;

// Everything wrong with a page's list against the endpoint row's `unanswered`,
// compared as multisets, since a parameterised test repeats its name.
export function noAnswerListProblems(html, t) {
  const listed = noAnswerListIn(html).sort();
  const published = (t.unanswered ?? []).map(endpointLine).sort();
  if (listed.length !== published.length) return [`lists ${listed.length}, endpoint ${published.length}`];
  const i = listed.findIndex((x, k) => x !== published[k]);
  return i < 0 ? [] : [`lists "${listed[i]}", endpoint "${published[i]}"`];
}

// Each target page lists the tests its endpoint row publishes as unanswered,
// with the same operation, file, name, reason and second attempt, and a page
// whose row has none lists none. The hermetic build's committed data may hold
// none, so the fixture page holds the same check to a row that does.
export function noAnswerListSweep(pageOf, latestTargets) {
  const mismatch = [];
  let pages = 0;
  let tests = 0;
  for (const t of latestTargets) {
    const page = pageOf(`/targets/${t.slug}/index.html`);
    if (!page || t.baseline) continue;
    pages++;
    tests += (t.unanswered ?? []).length;
    for (const p of noAnswerListProblems(page, t)) mismatch.push(`${t.slug}: ${p}`);
  }
  return {
    ok: pages > 0 && mismatch.length === 0,
    label: "a target page lists the tests that got no answer that its endpoint row publishes, with the same reasons",
    detail: `${pages} page(s) read; ${mismatch.slice(0, 4).join("; ")}`,
    note: `${pages} pages, ${tests} tests compared`,
  };
}

// A lettered row holding tests that got no answer says how its fails divide
// in one line above its two lists, and the line is the endpoint's counts and
// the lists' own: wrong answers are the divergences listed under "Where it
// falls short", no answers are the tests listed under "Tests that got no
// answer", and the two add up to the whole. Every other row states no such
// line. The latest run's page reads both lists; a past run's page keeps no
// lists, so its line is held to the endpoint alone. The hermetic build's
// committed data may hold no such row, so the fixture page holds the same
// check to one that does.
export function failCountSweep(pageOf, latestTargets, runs) {
  const mismatch = [];
  let pages = 0;
  let rows = 0;
  for (const t of latestTargets) {
    const page = pageOf(`/targets/${t.slug}/index.html`);
    if (!page || t.baseline) continue;
    pages++;
    if (failCountsIn(page, t.slug).length) rows++;
    for (const p of failCountProblems(page, t)) mismatch.push(`${t.slug}: ${p}`);
  }
  for (const run of runs) {
    for (const t of run.targets) {
      if (t.baseline || t.carried) continue;
      const page = pageOf(`/targets/${t.slug}/${run.id}/index.html`);
      if (!page) continue;
      pages++;
      for (const p of failCountProblems(page, t, { lists: false })) mismatch.push(`${t.slug}/${run.id}: ${p}`);
    }
  }
  return {
    ok: pages > 0 && mismatch.length === 0,
    label: "a lettered row with tests that got no answer says how its fails divide, in the endpoint's counts and its lists', and no other row does",
    detail: `${pages} page(s) read; ${mismatch.slice(0, 6).join(", ")}`,
    note: `${pages} pages, ${rows} with a fail-count line`,
  };
}

// A change of grading criteria is a fact about a run, not about any target in
// it, so the board says it once, in a notice above its rows, and no row or
// target page carries a label of its own. The notice is on each run's board,
// and on the home board when the latest run is the one, exactly when that run
// is the first under the current criteria. `runs` is runs.json's list, newest
// first, so the run before each one is the next in the list.
// A row's label, or one on a "Biggest moves" chip, which names a target too.
const labelled = (html) => (html.match(/data-method-(?:change|mover)(?:=""|\s|>)/g) ?? []).length;
const noticed = (html) => /data-method-notice(?:=""|\s|>)/.test(html);
export function methodChangeSweep(pageOf, runs) {
  const mismatch = [];
  let boards = 0;
  let pages = 0;
  let noticesWanted = 0;
  const board = (where, html, want) => {
    boards++;
    if (want) noticesWanted++;
    if (noticed(html) !== want) mismatch.push(`${where}: notice ${noticed(html)}, wanted ${want}`);
    if (labelled(html)) mismatch.push(`${where}: ${labelled(html)} row label(s)`);
  };
  runs.forEach((run, i) => {
    const want = methodChangedBetween(runs[i + 1]?.date, run.date);
    const runBoard = pageOf(`/runs/${run.id}/index.html`);
    if (runBoard) board(`/runs/${run.id}`, runBoard, want);
    if (i === 0 && pageOf("/index.html")) board("home board", pageOf("/index.html"), want);
    // Each target's page once, with the latest run, and its page for every run.
    for (const t of run.targets) {
      const paths = [`/targets/${t.slug}/${run.id}/index.html`, ...(i === 0 ? [`/targets/${t.slug}/index.html`] : [])];
      for (const path of paths) {
        const page = pageOf(path);
        if (!page) continue;
        pages++;
        if (labelled(page)) mismatch.push(`${path}: ${labelled(page)} row label(s)`);
      }
    }
  });
  return {
    ok: boards > 0 && pages > 0 && mismatch.length === 0,
    label: "a board says the method changed in one notice above its rows, exactly on the first run under the current criteria, and no row or target page labels it",
    detail: `${boards} board(s) and ${pages} target page(s) read; ${mismatch.slice(0, 4).join(", ")}`,
    note: `${boards} boards, ${noticesWanted} wanting the notice; ${pages} target pages`,
  };
}

// The fixture page (fixtures/board/_data/unanswered.js), built through the
// publish's own steps with the target page's components. Each test that got
// no answer counts as a fail: the row keeps its letter, lists its wrong
// answers and its unanswered tests apart, and says in one line how the two
// add up to its fails, in the endpoint's counts. A run that got no answer at
// all stays not scored, with a grey chip, beside it. `una` is the fixture's
// data and `page` the built page.
export function unansweredFixtureChecks(una, page) {
  // Sliced at the next case's marker: the operations list holds sections of its own.
  const caseOf = (key) => (page.split(`data-case="${key}">`)[1] ?? "").split(/data-case="/)[0];
  const chipOf = (html) => ({
    letter: (html.match(/grade-chip[^"]*grade-([a-z+-]+)[^>]*>\s*<span aria-hidden="true">([^<]*)</) ?? [, "", ""]).slice(1),
  });
  const graded = caseOf("graded");
  // The two lists quote test names as the suite writes them, and a name can
  // hold the very words the scan below looks for (PutItem's `number format
  // rejects "NaN"`). Each list is held to the endpoint by its own check, so
  // the scan reads the row without them.
  const withoutLists = ["findings", "unanswered"].reduce((h, id) => {
    const at = h.indexOf(`id="${id}"`);
    if (at < 0) return h;
    const end = h.indexOf("<h2", at + 1);
    return h.slice(0, at) + (end < 0 ? "" : h.slice(end));
  }, graded);
  const gEnd = una.gradedEndpoint;
  const [gBand, gLetter] = chipOf(graded).letter;
  const gradedProblems = [
    !(unansweredOf(gEnd) > 0) && "the fixture row holds no unanswered test",
    gEnd.grade.letter == null && "the endpoint gives it no letter",
    gLetter !== gEnd.grade.letter && `chip "${gLetter}", endpoint ${gEnd.grade.letter}`,
    (gBand === "none" || !gBand) && `chip band "${gBand}"`,
    ...failCountProblems(graded, gEnd),
    ...tierProblems(graded, gEnd),
    /not scored|NaN|undefined/.test(plainText(withoutLists)) && "reads not scored, NaN or undefined",
    !/id="findings"/.test(graded) && "no list of wrong answers",
    !/id="unanswered"/.test(graded) && "no list of tests that got no answer",
    !/counts as a fail/.test(plainText(graded)) && "the list does not say each counts as a fail",
    /href="\/methodology#not-scored/.test(graded) && "links its unanswered tests to not scored",
  ].filter(Boolean);

  const refusedHtml = caseOf("run-level");
  const rEnd = una.refusedEndpoint;
  const [rBand, rLetter] = chipOf(refusedHtml).letter;
  const refusedProblems = [
    kindOf(rEnd) !== "run" && `the fixture row is "${kindOf(rEnd)}", not run-level`,
    rLetter !== "–" && `chip "${rLetter}"`,
    rBand !== "none" && `chip band "${rBand}", wanted the grey "none"`,
    !/Grade not scored/.test(plainText(refusedHtml)) && "no screen-reader grade",
    !/None to list, because[\s\S]{0,200}?latest run got no answer/.test(refusedHtml) && "no findings line",
    failCountsIn(refusedHtml, rEnd.slug).length && "states a fail-count line",
    !shortStates(statedIn(refusedHtml, rEnd.slug), rEnd) && "its board row does not say the run got no answer",
  ].filter(Boolean);

  // Real DynamoDB is graded on its own rule: the fixture's change of rule
  // leaves its row at no divergence and full coverage, with nothing counted
  // as unanswered.
  const b = una.baselineEndpoint;

  // The first movement under the current criteria version reads like any
  // other: the board's notice says the method changed, once, above the rows,
  // so the row itself carries no label, seen or spoken.
  const moved = caseOf("moved");
  const movedProblems = [
    !moved.includes(una.moved.movement.deltaReading) && "the row renders no movement",
    /data-method-change/.test(moved) && "the row carries a method-change label",
    moved.includes(una.moved.movement.method.label) && "the row's spoken movement names the change of method",
  ].filter(Boolean);

  const listProblems = noAnswerListProblems(graded, gEnd);
  return [
    {
      ok: (gEnd.unanswered ?? []).length > 0 && listProblems.length === 0,
      label: "the fixture page lists the tests that got no answer that its endpoint row publishes, with the same reasons",
      detail: `${(gEnd.unanswered ?? []).length} tests compared; ${listProblems.join("; ")}`,
    },
    {
      ok: gradedProblems.length === 0,
      label: "a run with tests that got no answer keeps its letter and lists both kinds of fail, in counts that add up to the endpoint's",
      detail: `${una.graded.slug}: ${failCountsIn(graded, gEnd.slug)[0] ?? "no fail-count line"}; ${gradedProblems.join("; ")}`,
    },
    {
      ok: refusedProblems.length === 0,
      label: "a run that got no answer at all stays not scored, with a grey chip and no fail count",
      detail: refusedProblems.join("; "),
    },
    {
      ok: Boolean(b?.baseline && b.divergence.value === 0 && b.coverage.value === 100 && (b.counts.indeterminate ?? 0) === 0),
      label: "real DynamoDB reads no divergence and full coverage, with no test unanswered",
      detail: JSON.stringify({ divergence: b?.divergence, coverage: b?.coverage, indeterminate: b?.counts?.indeterminate }),
    },
    {
      ok: movedProblems.length === 0,
      label: "a movement across the criteria version's date carries no label on its row, since the board says it once above",
      detail: movedProblems.join("; "),
    },
  ];
}
