// A smoke test for the built site.
//
// `npm test` stops at the lib/ boundary: nothing there loads eleventy.config.js,
// resolves a permalink, or renders a template. Most of what can go wrong in a
// page is therefore invisible to it. Two bugs shipped on this branch were plain
// in the built HTML and green in the test suite the whole time.
//
// Two ways to run it.
//
// `npm run check:build` builds hermetically: `fetch` is stubbed to reject, so
// every data file takes its committed-fallback path and the result depends on
// the repo alone, never on GitHub being reachable. That keeps it usable as a
// pull-request gate - a red run means the code broke, not that an API had a bad
// minute - and it is the only thing that exercises the fallback path at all.
//
// `node scripts/check-build.mjs --built <dir>` checks a directory that has
// already been built, which is how the deploy uses it. The deploy builds from a
// live fetch, so a hermetic build there would assert everything about a board
// assembled from the committed snapshot and then ship a different one.
//
// The build under test names its own inputs in build-evidence.json, so the
// data-level checks read what these pages were rendered from either way.

import { mkdtemp, readFile, rm, glob } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

import { GRADE_BANDS, gradeOf, gradingCriteriaEffectiveLabel, gradingVersionEffectiveLabel, rowConfigurationOf } from "../lib/scoring.mjs";
import { checkAPlusPremise } from "../lib/premise.mjs";
import { checkRegionalNotes, expectedRegionalNotes } from "../lib/regional-note.mjs";
import { checkProseLiterals } from "../lib/prose-literals.mjs";
import notScoredFixture from "../fixtures/board/_data/notScored.js";
import { partitionProblems } from "../lib/letterless.mjs";
import { OPERATION_MARKS } from "../lib/matrix.mjs";
import { directoryEntriesIn, licenceGaps } from "../lib/licence-links.mjs";
import { FEATURE_LABELS } from "../lib/capabilities.mjs";
import { NO_ANSWER_HREF } from "../lib/unanswered.mjs";
import { failCountProblems, failCountsIn, kindOf, plainText, shortStates, statedIn, statementProblems, tierProblems, unansweredOf } from "../lib/not-scored-check.mjs";
import unansweredFixture from "../fixtures/board/_data/unanswered.js";
import probeFaultFixture from "../fixtures/board/_data/probeFault.js";
import { probeFaultPageProblems } from "../lib/probe-faults.mjs";
import { figureDashIn } from "../lib/figure-dash.mjs";

const failures = [];
const check = (ok, label, detail = "") => {
  if (ok) return console.log(`  ok    ${label}`);
  failures.push(`${label}${detail ? `: ${detail}` : ""}`);
  console.log(`  FAIL  ${label}${detail ? ` - ${detail}` : ""}`);
};

// The two artefacts the A+ premise is checked from, read out of the build
// itself rather than off disk. build-evidence.json is written by the build
// under test and names the data those pages were rendered from, so this reads
// the live fetch on the deploy and the committed fallback on a hermetic run,
// without either path having to know which it is.
async function loadPublishedData(dir) {
  const evidence = JSON.parse(await readFile(join(dir, "build-evidence.json"), "utf8"));
  return { summary: evidence.summary, splits: evidence.splits ?? [] };
}

// `--built <dir>`: check a directory somebody else built. Otherwise build one.
const builtAt = process.argv.includes("--built")
  ? process.argv[process.argv.indexOf("--built") + 1]
  : null;
if (process.argv.includes("--built") && !builtAt) {
  console.error("--built needs a directory");
  process.exit(1);
}

const out = builtAt ?? (await mkdtemp(join(tmpdir(), "paritysuite-build-")));

let pages = [];
try {
  // The CLI rather than the JS API: eleventy.config.js returns
  // `dir: { output: "_site" }`, which wins over the API's output argument, and
  // building into _site would clobber whatever someone is serving locally.
  // `--output` does override it. The preload is what removes the network.
  if (!builtAt) {
    execFileSync("npx", ["@11ty/eleventy", "--output", out], {
      stdio: ["ignore", "inherit", "inherit"],
      env: { ...process.env, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import ./scripts/no-network.mjs`.trim() },
    });
  } else {
    console.log(`Checking the build already at ${out}.`);
  }

  for await (const f of glob("**/*.html", { cwd: out })) pages.push(f);
  // The text outputs too: llms.txt and llms-full.txt are built for machine
  // consumption, which made them the one surface exempt from the retired-
  // wording and NaN scans - and the one place a stale phrase survived a
  // conversion. The structural checks below filter by path, so text files
  // pass through them untouched.
  for await (const f of glob("**/*.txt", { cwd: out })) pages.push(f);
  const read = async (f) => ({ path: `/${f}`, html: await readFile(join(out, f), "utf8") });
  const docs = await Promise.all(pages.map(read));

  console.log(
    builtAt
      ? `\nChecking ${docs.length} pages as built.\n`
      : `\nBuilt ${docs.length} pages from the committed fallback.\n`,
  );

  // Every check below reads from `docs`, so an empty collection would let all of
  // them pass by vacuous truth. Stop here instead of reporting a green run.
  if (!docs.length) {
    console.error("Collected no pages from the build output; the checks below would pass on nothing.\n");
    process.exit(1);
  }

  check(docs.length > 100, "builds a plausible number of pages", `got ${docs.length}`);
  check(docs.some((d) => d.path === "/index.html"), "builds a home page");
  check(docs.some((d) => /^\/targets\/[^/]+\/\d{4}-\d{2}-\d{2}\//.test(d.path)), "builds per-run target pages");

  // A code block's placeholder survives as text. The highlighter passes a
  // `text` fence through unescaped, so `<slug>` became a stray tag and the
  // badge URL lost the one part a reader has to fill in.
  const agentsDoc = docs.find((d) => d.path === "/for-agents/index.html");
  check(
    /results\/&lt;slug&gt;\.badge\.json/.test(agentsDoc?.html ?? ""),
    "the agents page shows the badge URL with its <slug> placeholder escaped",
  );

  // The board actually has rows on it, and it has all of them. Every other
  // check here passes on an empty board: the home page still builds, its links
  // still resolve, and the per-target pages are paginated from a different list
  // entirely.
  //
  // This is the check that would have caught the standings filter keying on a
  // field the committed fallback does not carry, which rendered a home page
  // with no engines on it while all 315 unit tests stayed green. A hermetic run
  // is exactly the case it broke in, because that is the run that reads the
  // fallback. Counting distinct target links rather than list items keeps it
  // honest about what a row is for: getting the reader to an engine.
  //
  // The expected set comes from the endpoint this same build wrote, rather than
  // a floor typed here. "At least five" passed on eight real targets, so losing
  // one or two projects - which is what a disclosure rendering the wrong branch
  // could look like - passed silently, and the number needed maintaining every
  // time a target joined.
  const emulatorDirectory = docs.find((d) => d.path === "/targets/index.html");
  check(Boolean(emulatorDirectory), "builds the emulator directory");
  check(
    Boolean(emulatorDirectory) && !/href="\/targets\/dynamodb"/.test(emulatorDirectory.html),
    "the emulator directory excludes the real DynamoDB baseline",
  );
  const homeDoc = docs.find((d) => d.path === "/index.html");
  const linked = new Set([...(homeDoc?.html ?? "").matchAll(/href="\/targets\/([a-z0-9-]+)"/g)].map((m) => m[1]));
  const scored = JSON.parse(await readFile(join(out, "data", "latest.json"), "utf8"))
    .targets.filter((t) => t.slug !== "dynamodb")
    .map((t) => t.slug);
  const missing = scored.filter((slug) => !linked.has(slug));
  check(
    scored.length > 0 && missing.length === 0,
    "the board reaches every scored engine, builds included",
    `${linked.size} of ${scored.length} linked${missing.length ? `; missing ${missing.join(", ")}` : ""}`,
  );

  // A project's row names its configuration, as the README table does, so a
  // reader can tell which build the figures belong to. Checked on the rendered
  // board rather than only in lib/, because the unit test cannot see whether
  // the template calls the filter or what the markup makes of the result. Read
  // from the row's own name link, so a configuration printed anywhere else on
  // the page cannot stand in for it.
  const nameOf = (slug) => {
    const link = new RegExp(`<a\\b[^>]*\\bdata-standing-name="${slug}"[^>]*>([\\s\\S]*?)</a>`).exec(homeDoc?.html ?? "");
    return link ? link[1].replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim() : null;
  };
  const namedRows = JSON.parse(await readFile(join(out, "data", "latest.json"), "utf8"))
    .targets.filter((t) => t.standsForProject !== false && rowConfigurationOf(t.slug));
  const unnamed = namedRows.filter((t) => nameOf(t.slug) !== `${t.display} · ${rowConfigurationOf(t.slug)}`);
  check(
    namedRows.length > 0 && unnamed.length === 0,
    "the board names the configuration of every project row that has one",
    `${namedRows.length - unnamed.length} of ${namedRows.length} named${unnamed.length ? `; missing ${unnamed.map((t) => t.slug).join(", ")}` : ""}`,
  );

  // A target page says its run is not scored in place of naming a headline
  // region, exactly when the endpoint gives that target no letter for a reason
  // other than being the baseline. The sentence opens the per-region drilldown,
  // which renders only where the per-region data exists, so a page without the
  // drilldown expects no sentence either. The fixture's region-intro page below
  // renders the not-scored branch, which real data may not reach.
  const notScoredMismatch = [];
  let targetPagesRead = 0;
  let expectedNotScored = 0;
  for (const t of JSON.parse(await readFile(join(out, "data", "latest.json"), "utf8")).targets) {
    const page = docs.find((d) => d.path === `/targets/${t.slug}/index.html`);
    if (!page) continue;
    targetPagesRead++;
    const drilldown = /id="regions"/.test(page.html);
    const expected = drilldown && t.grade.letter === null && t.grade.qualifier === "not scored";
    if (expected) expectedNotScored++;
    if (/This run is not scored, so no region has/.test(page.html) !== expected) notScoredMismatch.push(`${t.slug} (expected ${expected})`);
  }
  check(
    targetPagesRead > 0 && notScoredMismatch.length === 0,
    "a target page says its run is not scored exactly when it has no letter",
    `${targetPagesRead} page(s) read; ${notScoredMismatch.join(", ")}`,
  );
  console.log(`        ${targetPagesRead} pages, ${expectedNotScored} expected not scored`);

  // Every target page, and every project entry in the directory, names the
  // licence the endpoint publishes for that target and links to its text. Read
  // from the marked link itself, so a licence named somewhere else on the page
  // cannot stand in for it, and compared with latest.json rather than with the
  // registry, so the page and the endpoint cannot disagree.
  const latestTargets = JSON.parse(await readFile(join(out, "data", "latest.json"), "utf8")).targets;
  const publishedLicence = (slug) => latestTargets.find((t) => t.slug === slug)?.licence ?? null;
  const licencePages = latestTargets
    .map((t) => ({ slug: t.slug, html: docs.find((d) => d.path === `/targets/${t.slug}/index.html`)?.html }))
    .filter((p) => p.html);
  const licencePageGaps = licenceGaps(licencePages, publishedLicence);
  check(
    licencePages.length > 0 && licencePageGaps.length === 0,
    "every target page links the licence its endpoint row publishes",
    `${licencePages.length} page(s) read; ${licencePageGaps.slice(0, 3).join("; ")}`,
  );
  const directoryEntries = directoryEntriesIn(emulatorDirectory?.html);
  const licenceEntryGaps = licenceGaps(directoryEntries, publishedLicence);
  check(
    directoryEntries.length > 0 && licenceEntryGaps.length === 0,
    "every directory entry links the licence its endpoint row publishes",
    `${directoryEntries.length} entr(ies) read; ${licenceEntryGaps.slice(0, 3).join("; ")}`,
  );
  console.log(`        ${licencePages.length} target pages, ${directoryEntries.length} directory entries`);

  // Skips whose capability probe the target crashed on are counted beside
  // coverage, on the target page against latest.json and on each per-run page
  // against that run in runs.json, and a row without any shows nothing extra.
  // The fixture page below holds the nonzero case, since the committed data
  // may hold none.
  const runsDoc = JSON.parse(await readFile(join(out, "data", "runs.json"), "utf8"));
  const probeFaultMismatch = [];
  let probeFaultPages = 0;
  for (const t of latestTargets) {
    const page = docs.find((d) => d.path === `/targets/${t.slug}/index.html`);
    if (!page || t.baseline) continue;
    probeFaultPages++;
    for (const p of probeFaultPageProblems(page.html, t.counts.skippedOnFault)) probeFaultMismatch.push(`${t.slug}: ${p}`);
  }
  for (const run of runsDoc.runs) {
    for (const t of run.targets) {
      const page = docs.find((d) => d.path === `/targets/${t.slug}/${run.id}/index.html`);
      if (!page || t.baseline) continue;
      probeFaultPages++;
      for (const p of probeFaultPageProblems(page.html, t.counts.skippedOnFault)) probeFaultMismatch.push(`${t.slug} ${run.id}: ${p}`);
    }
  }
  check(
    probeFaultPages > 0 && probeFaultMismatch.length === 0,
    "target and run pages count the skips a crashed probe caused as their endpoint does, and show nothing where there are none",
    `${probeFaultPages} page(s) read; ${probeFaultMismatch.slice(0, 3).join("; ")}`,
  );
  console.log(`        ${probeFaultPages} pages`);

  // A run that got no answer at all publishes nothing beneath its headline:
  // every operation and feature reads not scored for that reason, with no
  // counts, and the findings section says why it lists none. Only such a run
  // says so, so a run with an answer to even one test keeps its figures.
  const runLevelMismatch = [];
  let runLevelPages = 0;
  let runLevelExpected = 0;
  for (const t of JSON.parse(await readFile(join(out, "data", "latest.json"), "utf8")).targets) {
    const page = docs.find((d) => d.path === `/targets/${t.slug}/index.html`);
    if (!page || t.baseline) continue;
    runLevelPages++;
    // Read from the answered counts, so the check does not lean on the field
    // that counts the unanswered ones.
    // A run that recorded no test at all is the same case, with a total of 0.
    const expected = t.counts.passed + t.counts.failed + t.counts.skipped === 0;
    if (expected) runLevelExpected++;
    // The spoken line, once per operation and feature; the tooltip repeats it.
    const says = (page.html.match(/sr-only">[^<]*: not scored, because the run got no answer</g) ?? []).length;
    const findingsLine = /None to list, because[\s\S]{0,200}?latest run got no answer/.test(page.html);
    const counted = /\d+ diverging|\d+ not attempted|\(\d[\d,]* (?:pass|fail|skip)/.test(page.html);
    const ok = expected
      ? says === t.areas.length + t.capabilities.length && findingsLine && !counted
      : says === 0 && !findingsLine;
    if (!ok) runLevelMismatch.push(`${t.slug} (expected ${expected}, ${says} lines, findings line ${findingsLine}, counted ${counted})`);
  }
  check(
    runLevelPages > 0 && runLevelMismatch.length === 0,
    "a run that got no answer publishes no operation, feature or finding beneath its headline, and only such a run",
    `${runLevelPages} page(s) read; ${runLevelMismatch.join(", ")}`,
  );
  console.log(`        ${runLevelPages} pages, ${runLevelExpected} expected to have got no answer`);

  // A not-scored row says why, in figures the endpoint publishes, everywhere
  // it is shown. Each statement carries `data-not-scored`, so the check reads
  // the element the page means rather than any sentence that matches. The
  // page's sentence is parsed back into its figures (how many got no answer,
  // of how many, the reasons' counts, passed, failed, not attempted) and each
  // is compared with the endpoint; the board's cell or build line and the
  // directory's entry have to state the count as a whole number; and each
  // tier bar has to state its own tier's count. The same holds on every
  // per-run page and run board against runs.json.
  const unansweredMismatch = [];
  let unansweredRows = 0;
  let unansweredRead = 0;
  const pageOf = (path) => docs.find((d) => d.path === path)?.html ?? null;
  const directoryHtml = emulatorDirectory?.html ?? "";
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
    if (problems.length) unansweredMismatch.push(`${where}: ${problems.join("; ")}`);
    return kind;
  };
  const boardHtml = pageOf("/index.html") ?? "";
  for (const t of latestTargets) {
    const page = pageOf(`/targets/${t.slug}/index.html`);
    if (!page || t.baseline) continue;
    unansweredRead++;
    const kind = checkRow(t, { page, board: boardHtml, where: `/targets/${t.slug}` });
    if (kind) unansweredRows++;
    if (directoryHtml.includes(`id="project-${t.slug}"`)) {
      const said = statedIn(directoryHtml, t.slug);
      if (kind ? !shortStates(said, t) : said.length) unansweredMismatch.push(`directory ${t.slug} says ${JSON.stringify(said)}`);
    }
  }
  let runPagesRead = 0;
  let runRowsExpected = 0;
  for (const run of JSON.parse(await readFile(join(out, "data", "runs.json"), "utf8")).runs) {
    const runBoard = pageOf(`/runs/${run.id}/index.html`);
    for (const t of run.targets) {
      if (t.baseline || t.carried) continue;
      const page = pageOf(`/targets/${t.slug}/${run.id}/index.html`);
      if (!page) continue;
      runPagesRead++;
      if (checkRow(t, { page, board: runBoard, where: `/targets/${t.slug}/${run.id}` })) runRowsExpected++;
    }
  }
  check(
    unansweredRead > 0 && runPagesRead > 0 && unansweredMismatch.length === 0,
    "a not-scored row states why in the endpoint's own figures, on its page, its tier bars, its board row and its directory entry, for the latest run and every past one",
    `${unansweredRead} target page(s) and ${runPagesRead} run page(s) read; ${unansweredMismatch.slice(0, 6).join(" | ")}`,
  );
  console.log(`        ${unansweredRead} pages, ${unansweredRows} expected to state why they are not scored; ${runPagesRead} run pages, ${runRowsExpected} expected`);

  // A lettered row holding tests that got no answer says how its fails divide
  // in one line above its two lists, and the line is the endpoint's counts and
  // the lists' own: wrong answers are the divergences listed under "Where it
  // falls short", no answers are the tests listed under "Tests that got no
  // answer", and the two add up to the whole. Every other row states no such
  // line. The latest run's page reads both lists; a past run's page keeps no
  // lists, so its line is held to the endpoint alone. The hermetic build's
  // committed data may hold no such row, so the fixture page below holds the
  // same check to one that does.
  const failCountMismatch = [];
  let failCountPages = 0;
  let failCountRows = 0;
  for (const t of latestTargets) {
    const page = pageOf(`/targets/${t.slug}/index.html`);
    if (!page || t.baseline) continue;
    failCountPages++;
    if (failCountsIn(page, t.slug).length) failCountRows++;
    for (const p of failCountProblems(page, t)) failCountMismatch.push(`${t.slug}: ${p}`);
  }
  for (const run of JSON.parse(await readFile(join(out, "data", "runs.json"), "utf8")).runs) {
    for (const t of run.targets) {
      if (t.baseline || t.carried) continue;
      const page = pageOf(`/targets/${t.slug}/${run.id}/index.html`);
      if (!page) continue;
      failCountPages++;
      for (const p of failCountProblems(page, t, { lists: false })) failCountMismatch.push(`${t.slug}/${run.id}: ${p}`);
    }
  }
  check(
    failCountPages > 0 && failCountMismatch.length === 0,
    "a lettered row with tests that got no answer says how its fails divide, in the endpoint's counts and its lists', and no other row does",
    `${failCountPages} page(s) read; ${failCountMismatch.slice(0, 6).join(", ")}`,
  );
  console.log(`        ${failCountPages} pages, ${failCountRows} with a fail-count line`);

  // The board labels a movement as a change of method exactly where runs.json
  // does: on each run's board, the rows whose movement.methodChange is set.
  const methodMismatch = [];
  let methodBoards = 0;
  let methodRows = 0;
  for (const run of JSON.parse(await readFile(join(out, "data", "runs.json"), "utf8")).runs) {
    const runBoard = pageOf(`/runs/${run.id}/index.html`);
    if (!runBoard) continue;
    methodBoards++;
    const want = run.targets.filter((t) => t.movement?.methodChange).length;
    const got = (runBoard.match(/data-method-change(?:=""|\s|>)/g) ?? []).length;
    methodRows += want;
    if (got !== want) methodMismatch.push(`${run.id}: ${got} labelled, endpoint ${want}`);
  }
  check(
    methodBoards > 0 && methodMismatch.length === 0,
    "a run board labels a change of method on exactly the rows runs.json marks",
    `${methodBoards} board(s) read; ${methodMismatch.slice(0, 4).join(", ")}`,
  );
  console.log(`        ${methodBoards} run boards, ${methodRows} rows marked`);

  // Each statement links "got no answer" to the rule, which has to exist.
  const methodologyHtml = pageOf("/methodology/index.html") ?? "";
  check(
    methodologyHtml.includes(`id="${NO_ANSWER_HREF.split("#")[1]}"`),
    "the methodology carries the section a not-scored statement links to",
    NO_ANSWER_HREF,
  );

  // No sentence stands a dash in for a figure (lib/figure-dash.mjs says which
  // shapes count), in a page's text or in the words an attribute speaks
  // (aria-label, title), on the board, every run board, every target and
  // per-run page, and the text corpus.
  const spokenIn = (html) => [
    plainText(html.replace(/<script[\s\S]*?<\/script>/g, "").replace(/<style[\s\S]*?<\/style>/g, "")),
    ...[...html.matchAll(/(?:aria-label|title)="([^"]*)"/g)].map((m) => plainText(m[1])),
  ];
  const dashPages = [];
  let dashRead = 0;
  for (const d of docs) {
    if (!/^\/(?:index\.html|targets\/|runs\/|llms-full\.txt)/.test(d.path)) continue;
    dashRead++;
    const hit = spokenIn(d.html).map(figureDashIn).find(Boolean);
    if (hit) dashPages.push(`${d.path}: "${hit}"`);
  }
  check(
    dashRead > 0 && dashPages.length === 0,
    "no sentence on a board, a target or run page or the text corpus stands a dash in for a figure",
    `${dashRead} page(s) read; ${dashPages.length} with a dash: ${dashPages.slice(0, 5).join("; ")}`,
  );
  console.log(`        ${dashRead} pages scanned, ${dashPages.length} with a dash for a figure`);

  // The legend above a target's operations names every mark the list can
  // print, and every mark the list did print. The marks are the hidden glyph
  // spans: in the legend paragraph, then in the list below it.
  const glyphsIn = (html) => [...html.matchAll(/<span\b(?=[^>]*aria-hidden="true")[^>]*>([^<]{1,2})<\/span>/g)].map((m) => m[1].trim());
  const legendGaps = [];
  let legendsRead = 0;
  for (const page of docs.filter((d) => /^\/targets\/[^/]+\/index\.html$/.test(d.path) && /id="operations"/.test(d.html))) {
    const block = page.html.split('id="operations"')[1];
    const [legendPart, rest = ""] = block.split(/<div class="space-y-6"/);
    const listPart = rest.split(/<h2\b/)[0];
    const legend = new Set(glyphsIn(legendPart));
    legendsRead++;
    const missing = [...new Set([...OPERATION_MARKS, ...glyphsIn(listPart)])].filter((g) => !legend.has(g));
    if (missing.length) legendGaps.push(`${page.path}: ${missing.join(" ")}`);
  }
  check(
    legendsRead > 0 && legendGaps.length === 0,
    "a target's operations legend names every mark the list can print",
    `${legendsRead} legend(s) read; ${legendGaps.join("; ")}`,
  );
  console.log(`        ${legendsRead} legends, ${OPERATION_MARKS.length} marks`);

  // The directory's feature lists print each reading in words beside its mark,
  // and "How to read feature support" above them says what each word means. It
  // has to name every reading the lists can print, and every one they did.
  const guide = /<details class="reading-guide">([\s\S]*?)<\/details>/.exec(emulatorDirectory?.html ?? "")?.[1] ?? "";
  const guideText = guide.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").toLowerCase();
  const printed = [...(emulatorDirectory?.html ?? "").matchAll(/<span aria-hidden="true">[^<]{1,2}<\/span> ([^<]+)<\/dd>/g)].map((m) => m[1].trim());
  const unnamedReadings = [...new Set([...FEATURE_LABELS, ...printed])].filter((label) => !guideText.includes(label.toLowerCase()));
  check(
    guideText.length > 0 && printed.length > 0 && unnamedReadings.length === 0,
    "the directory's feature legend names every reading its lists can print",
    `${printed.length} readings printed, ${FEATURE_LABELS.length} possible${unnamedReadings.length ? `; unnamed: ${unnamedReadings.join(", ")}` : ""}`,
  );

  // The same completeness question for the directory, which is now the page the
  // nav, both retired routes and the methodology all point at. Asserting the
  // page exists and keeps the baseline out says nothing about whether it lists
  // anything: an empty directory satisfied both.
  //
  // Counted over project anchors rather than target links, because the directory
  // deliberately nests a project's other builds inside its parent's entry - so
  // the expected set is the scored slugs that reach a project entry of their own
  // or are named as a build within one, which is every scored slug exactly once.
  const entries = new Set(
    [...(emulatorDirectory?.html ?? "").matchAll(/id="project-([a-z0-9-]+)"/g)].map((m) => m[1]),
  );
  const directoryLinks = new Set(
    [...(emulatorDirectory?.html ?? "").matchAll(/href="\/targets\/([a-z0-9-]+)"/g)].map((m) => m[1]),
  );
  const unreached = scored.filter((slug) => !entries.has(slug) && !directoryLinks.has(slug));
  check(
    // `scored.length > 0` as well as the entry count: an empty expected set
    // leaves `unreached` empty too, so without it a build that published no
    // engines at all would satisfy this by having any entry whatsoever.
    scored.length > 0 && entries.size > 0 && unreached.length === 0,
    "the emulator directory reaches every scored engine, builds included",
    `${entries.size} project entries covering ${scored.length - unreached.length} of ${scored.length} engines${unreached.length ? `; missing ${unreached.join(", ")}` : ""}`,
  );

  // Every internal link has to resolve. This is the check that would have caught
  // 55 dead links when the synthesised baseline stopped getting dated pages but
  // two templates carried on linking to them.
  const built = new Set(docs.map((d) => d.path.replace(/index\.html$/, "").replace(/\/$/, "")));
  const dead = new Set();
  for (const d of docs) {
    for (const m of d.html.matchAll(/href="(\/[^"#?]*)"/g)) {
      const href = m[1].replace(/\/$/, "");
      if (built.has(href) || href.endsWith(".xml") || href.endsWith(".json") || href.endsWith(".txt")) continue;
      if (/\.(css|js|png|svg|ico|woff2?)$/.test(href)) continue;
      dead.add(`${href} (from ${d.path})`);
    }
  }
  check(dead.size === 0, "every internal link resolves to a built page", [...dead].slice(0, 5).join("; "));

  // No page ships the source of an interpolation instead of its value.
  //
  // llms-full.txt concatenated the prose pages by reading them off disk, so the
  // moment those pages gained their first `{{ }}` the corpus started shipping
  // four of them raw - the criteria version, its effective date and the
  // coverage-weighting sentence, in the one place an agent reading text rather
  // than JSON goes for them. The HTML was fine, which is why nothing noticed.
  const unrendered = docs
    .filter((d) => d.html.includes("{{"))
    .map((d) => `${d.path} (${d.html.match(/\{\{[^}]*\}\}/)?.[0] ?? "{{"})`);
  check(
    unrendered.length === 0,
    "no built page ships an unrendered template expression",
    unrendered.slice(0, 5).join("; "),
  );

  // The house style has no em dashes. Test titles come from the suite carrying
  // them, so they are normalised on the way out; this is what proves it.
  const dashed = docs.filter((d) => d.html.includes("—")).map((d) => d.path);
  check(dashed.length === 0, "no em dashes in any built page", dashed.slice(0, 3).join(", "));

  // The baseline is synthesised, never measured, so a page claiming it was
  // tested on a given date would contradict the pipeline it comes from.
  const baselineDated = docs.filter((d) => /^\/targets\/dynamodb\/\d{4}-\d{2}-\d{2}\//.test(d.path));
  check(baselineDated.length === 0, "the synthesised baseline gets no per-run pages", baselineDated.slice(0, 3).map((d) => d.path).join(", "));

  // A per-run page that renders a target's gaps must name the run it is for,
  // or the frozen figure it shows is indistinguishable from the current one.
  const dated = docs.filter((d) => /^\/targets\/[^/]+\/\d{4}-\d{2}-\d{2}\//.test(d.path));
  const undatedPages = dated.filter((d) => {
    const date = d.path.split("/")[3];
    return !d.html.includes(date) && !d.html.includes(date.replace(/-/g, ""));
  });
  check(undatedPages.length === 0, "every per-run page states its own run date", undatedPages.slice(0, 3).map((d) => d.path).join(", "));

  // The fallback keeps findings for the newest measurement only, so the newest
  // per-run pages have to itemise their failures with a source link. Without
  // this, the whole check would be exercising the degraded rendering that shows
  // when detail is absent, and would prove nothing about the page that ships.
  const itemised = dated.filter((d) => /tests\/[\w\-./]+\.test\.ts:\d+/.test(d.html));
  check(itemised.length > 0, "the newest per-run pages itemise their failures", `${itemised.length} of ${dated.length} dated pages carry a pinned source link`);

  // And a test-source link has to point at a commit, not a branch, or it stops
  // describing the code that was measured as soon as the file moves. Scoped to
  // links into `tests/`: the footer links NOTICE on main, quite correctly, and
  // matching every blob link flagged that as a failure.
  const unpinned = itemised.filter((d) => /\/blob\/(?:main|master)\/tests\//.test(d.html));
  check(unpinned.length === 0, "test-source links pin to a commit rather than a branch", unpinned.slice(0, 3).map((d) => d.path).join(", "));

  // Two plots per target page, and they must not be the same plot twice. The
  // filter was registered as `(series) => fn(series)`, which silently dropped
  // the options object, so the coverage call fell back to the divergence default
  // and the page rendered one metric under two headings. Every unit test passed,
  // because the library was right and the wiring was wrong. Geometry is compared
  // rather than headings: identical polylines is the symptom that matters.
  const targetPages = [];
  for (const path of pages) {
    if (!/^targets\/[^/]+\/index\.html$/.test(path)) continue;
    const html = await readFile(join(out, path), "utf8");
    const polylines = [...html.matchAll(/<polyline[^>]*points="([^"]+)"/g)].map((m) => m[1]);
    const axes = [...html.matchAll(/rotate\(-90\)[^>]*>([^<]+)<\/text>/g)].map((m) => m[1]);
    // A target with one run renders a note instead of plots, and the baseline
    // never renders them, so only pages that drew any are candidates.
    if (polylines.length === 0) continue;
    targetPages.push({ path, polylines, axes });
  }
  check(targetPages.length > 0, "target pages render history plots");
  const singlePlot = targetPages.filter((p) => p.polylines.length !== 2);
  check(singlePlot.length === 0, "every plotted target page draws exactly two plots", singlePlot.slice(0, 3).map((p) => `${p.path} drew ${p.polylines.length}`).join(", "));
  const duplicated = targetPages.filter((p) => p.polylines.length === 2 && p.polylines[0] === p.polylines[1]);
  check(duplicated.length === 0, "the two plots are different metrics, not the same one twice", duplicated.slice(0, 3).map((p) => p.path).join(", "));
  const mislabelled = targetPages.filter((p) => new Set(p.axes).size !== p.axes.length || p.axes.length !== 2);
  check(mislabelled.length === 0, "each plot names its own axis sense", mislabelled.slice(0, 3).map((p) => `${p.path}: ${p.axes.join(" / ")}`).join(", "));

  // Wording the conversion retired. A page still claiming a target can't lower
  // its divergence by attempting less, or framing the baseline as a flat 100%,
  // is the defect two review passes found by reading prose rather than code.
  const RETIRED = [
    "can't lower it by attempting less",
    "cannot lower it by attempting less",
    "at a flat 100%",
    "correctness over implemented operations, split into three tiers",
    // The grade introduction retired the bare-percentage headline and the
    // dual-encoded bar it needed a paragraph to explain.
    "the bar shows coverage coloured by divergence",
    "a short green bar is a target that is right about a narrow surface",
    // The baseline is framed by its divergence now, not the retired
    // correctness percentage.
    "the baseline, 100% by definition",
    // The rolling coverage weight replaced three discrete steps. The old
    // wording claimed more than the criteria deliver: it said the two figures
    // were never traded against each other, which the weight does, and it
    // named cap boundaries that no longer exist.
    "never summed, averaged or otherwise traded",
    "nothing is averaged, weighted or traded between the two",
    "under 90% of the suite grades no better than",
    "under 90% caps at B",
    "the coverage caps are what answers",
    "That leniency is what the coverage caps are for",
  ];
  // One alternation rather than 15 includes() per page: the same assertion over
  // one pass of the corpus instead of fifteen.
  const retired = new RegExp(RETIRED.map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"));
  const stale = [];
  for (const d of docs) {
    const hit = retired.exec(d.html);
    if (hit) stale.push(`${d.path}: "${hit[0]}"`);
  }
  check(stale.length === 0, "no built page carries wording the conversion retired", stale.slice(0, 3).join(", "));

  // Every grade chip must show a letter from the published set (or the
  // unscored dash). A chip showing anything else - "NaN", "undefined", an
  // empty string - means the derivation broke inside a template, which no
  // unit test sees.
  const badChips = [];
  let chipCount = 0;
  for (const d of docs) {
    if (!d.path.endsWith(".html")) continue;
    const { html } = d;
    for (const m of html.matchAll(/class="grade-chip[^"]*"[^>]*>\s*<span aria-hidden="true">([^<]*)<\/span>/g)) {
      chipCount++;
      const letter = m[1].trim();
      if (!["A+", "A", "B", "C", "D", "F", "–"].includes(letter)) badChips.push(`${d.path}: "${letter}"`);
    }
  }
  check(chipCount > 0, "grade chips render on the built pages", `found ${chipCount}`);
  check(badChips.length === 0, "every grade chip shows a letter from the published set", badChips.slice(0, 3).join(", "));

  // The yardstick is not graded, and the published surfaces agreeing about that
  // is a claim the methodology makes in as many words. Checking the letter set
  // was not enough to catch the last breach: the run pages, the targets index
  // and both chips on a target's own page each graded the baseline A+ from its
  // raw figures while the README, the badges and the endpoints had stopped, and
  // every chip was a valid letter, so the build stayed green. This reads the
  // chip inside each rendered baseline row instead.
  const graded = [];
  for (const d of docs) {
    const { html } = d;
    // Each block from a link to the baseline's page up to the next one, which
    // is the row or card that link belongs to.
    // The slug boundary matters: /targets/dynamodb is a prefix of
    // /targets/dynamodb-local, whose C would otherwise read as the baseline's.
    for (const block of html.split(/(?=href="\/targets\/dynamodb["/])/).slice(1)) {
      const chip = block.slice(0, 1200).match(/grade-chip[^>]*>\s*<span[^>]*>([^<]+)</);
      if (chip && chip[1].trim() !== "–") graded.push(`${d.path}: ${chip[1].trim()}`);
    }
  }
  check(
    graded.length === 0,
    "no built page gives the baseline a letter",
    graded.slice(0, 3).join(", "),
  );

  // A figure that renders as NaN% or undefined is the shape of a zero-vs-null
  // slip, which is the recurring defect class of this conversion.
  const broken = [];
  for (const d of docs) {
    const { html } = d;
    if (/NaN%|>undefined<|undefined%/.test(html)) broken.push(d.path);
  }
  check(broken.length === 0, "no built page renders NaN or undefined as a figure", broken.slice(0, 3).join(", "));

  // Global data does not resolve to a bare name inside a WebC component - it
  // needs $data - and the failure is silent. The legend rendered the string
  // "[object Object]" where its six bands belong and the coverage sentence
  // rendered empty, on the block a reader uses to check a letter, through every
  // test and every other build check.
  const unresolved = docs.filter((d) => d.path.endsWith(".html") && d.html.includes("[object Object]"));
  check(
    unresolved.length === 0,
    "no built page renders an object where a value belongs",
    unresolved.slice(0, 3).map((d) => d.path).join(", "),
  );

  // A movement indicator that renders an arrow has to render its reading too.
  // Both times a field was added to the model this release, the templates read
  // it before the committed fallback carried it, and the page rendered an empty
  // span: valid HTML, no error, and a row showing a bare arrow with no figure.
  // The arrow is the marker because it is the sibling that cannot be absent.
  // Counted rather than pattern-matched around the arrow: the legend colours a
  // bare glyph with the same class and has no reading to state, so anchoring on
  // the class flagged the legend. Every real indicator carries the
  // screen-reader sentence, so the two counts have to agree.
  const armless = [];
  for (const d of docs) {
    if (!d.path.endsWith(".html")) continue;
    const announced = (d.html.match(/diverged \d+\.\d+ percentage points (?:less|more)/g) ?? []).length;
    // Scoped to the indicators. The reading is ordinary prose too - the
    // changelog describes the change in the same words - and counting those
    // made a page with no indicators at all look like it had lost one.
    const shown = (
      d.html.match(/move-(?:improved|regressed)"[\s\S]{0,400}?\d+\.\d+pp (?:less|more)/g) ?? []
    ).length;
    if (announced !== shown) armless.push(`${d.path} (${shown} shown, ${announced} announced)`);
  }
  check(
    armless.length === 0,
    "a movement indicator states its reading, not just its arrow",
    armless.slice(0, 3).join(", "),
  );

  // And the legend has to carry every band, not merely avoid rendering wrong:
  // an empty loop leaves valid HTML and no letters at all.
  const home = docs.find((d) => d.path === "/index.html");
  // The full published letter set, built from the criteria rather than from
  // gradeLegendOf: iterating GRADE_BANDS missed A+ and F, and iterating the
  // legend makes the check self-referential, so dropping a letter from the
  // legend would drop it from the expectation too. The letter is escaped
  // because "A+" reads as a quantifier in a RegExp.
  const expectedLetters = ["A+", ...GRADE_BANDS.map((b) => b.letter), "F"];
  const missingBands = expectedLetters
    .filter(
      (letter) =>
        !new RegExp(`grade-chip[^"]*"[^>]*>\\s*${letter.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*<`).test(
          home?.html ?? "",
        ),
    );
  check(
    missingBands.length === 0,
    "the grade legend renders a chip for every band",
    missingBands.length ? `missing ${missingBands.join(", ")}` : "",
  );

  // Headings carry generated ids, so a fragment link can point at any section
  // without someone hand-writing an anchor first. Two anchors are still written
  // by hand because their slugs are published URLs the heading text would not
  // produce; a hand-written one whose slug matches its heading is a duplicate.
  const dupIds = [];
  const deadFrags = [];
  const idsByPage = new Map();
  for (const d of docs) {
    if (!d.path.endsWith(".html")) continue;
    const ids = [...d.html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
    idsByPage.set(d.path.replace(/index\.html$/, "").replace(/\/$/, ""), new Set(ids));
    const seen = new Set();
    for (const id of ids) {
      if (seen.has(id)) dupIds.push(`${d.path}: #${id}`);
      seen.add(id);
    }
  }
  check(dupIds.length === 0, "no page repeats an element id", dupIds.slice(0, 3).join(", "));

  // And a fragment link has to land on something. The dead-link check above
  // strips fragments, so a link to a section that never got an id passed it.
  for (const d of docs) {
    if (!d.path.endsWith(".html")) continue;
    for (const m of d.html.matchAll(/href="(\/[^"#]*)#([^"]+)"/g)) {
      const page = m[1].replace(/\/$/, "");
      const ids = idsByPage.get(page);
      if (ids && !ids.has(m[2])) deadFrags.push(`${d.path} -> ${m[1]}#${m[2]}`);
    }
  }
  check(deadFrags.length === 0, "every fragment link lands on an id that exists", [...new Set(deadFrags)].slice(0, 3).join(", "));

  // Nothing may survive the comment strip. The transform round-trips <pre>
  // blocks through placeholders and skips conditional comments, and a comment
  // containing the string "<pre" would take content with it. Cheap to assert,
  // and it is the failure that would be silent.
  // Every generated text format, not the two this check happened to collect.
  //
  // Twice now a pass has been scoped to HTML and the other outputs have been the
  // ones that broke: four raw `{{ }}` reached llms-full.txt, and then the prose
  // pages' build-time markers did. Both times the fix was to add the format that
  // failed, which leaves the next one uncovered. So this reads the whole output
  // tree and asserts the property directly - no built file of any kind ships a
  // developer comment - rather than trusting a list of extensions to stay
  // complete. Binary assets are skipped because they cannot carry one.
  const BINARY = /\.(png|jpe?g|gif|webp|avif|ico|woff2?|ttf|otf|eot|pdf|zip|mp4|webm)$/i;
  const generated = [];
  for await (const f of glob("**/*", { cwd: out, withFileTypes: true })) {
    if (!f.isFile() || BINARY.test(f.name)) continue;
    generated.push(join(f.parentPath ?? f.path, f.name));
  }
  const commented = [];
  for (const path of generated) {
    if (/<!--(?!\[if)/.test(await readFile(path, "utf8"))) commented.push(path.slice(out.length));
  }
  check(
    generated.length >= docs.length,
    "the comment scan reaches every generated file, not only the collected pages",
    `${generated.length} generated, ${docs.length} collected`,
  );
  const leftoverComments = commented.map((path) => ({ path }));
  check(
    leftoverComments.length === 0,
    "no built page ships a developer comment",
    leftoverComments.slice(0, 3).map((d) => d.path).join(", "),
  );

  // The date the current criteria version took effect is a predicate as well
  // as a caption: the movement across it carries the method-change label. A
  // page stating a different one would caption history differently from the
  // way the board treats it. The methodology renders it, and nowhere else
  // states a date of its own. The earlier date, from which runs carry a letter
  // at all, is the feed's predicate and is held to the same rule below.
  const criteriaLabels = [gradingVersionEffectiveLabel(), gradingCriteriaEffectiveLabel()];
  const methodology = docs.find((d) => d.path === "/methodology/index.html");
  check(
    Boolean(methodology?.html.includes(criteriaLabels[0])),
    "the methodology renders the criteria version's date from the constant",
    `looking for "${criteriaLabels[0]}"`,
  );

  // Any other long-form date on a page that also talks about the criteria is a
  // second copy waiting to drift. The methodology is the one that may carry it.
  const strayDates = [];
  for (const d of docs) {
    if (!d.path.endsWith(".html") || d.path === "/methodology/index.html") continue;
    for (const m of d.html.matchAll(/\b\d{1,2} (?:January|February|March|April|May|June|July|August|September|October|November|December) 20\d\d\b/g)) {
      if (!criteriaLabels.includes(m[0])) continue;
      // The date itself is fine to print; stating it as the criteria's effective
      // date somewhere other than the one page that owns it is not.
      const around = d.html.slice(Math.max(0, m.index - 200), m.index + 200);
      if (/criteria|in effect from/i.test(around)) strayDates.push(`${d.path}: "${m[0]}"`);
    }
  }
  check(
    strayDates.length === 0,
    "no page other than the methodology dates the criteria itself",
    strayDates.slice(0, 3).join(", "),
  );

  // No figure typed by hand beside one the build derives, on every hand-authored
  // prose page. Read from the markdown source rather than the output,
  // because a rendered value and a typed one are the same characters by the time
  // they reach a page - which is how five claims drifted while every check here
  // stayed green. The rule and its exemption mechanism are in lib/prose-literals.mjs.
  const prose = await checkProseLiterals(join(dirname(fileURLToPath(import.meta.url)), "..", ".."));
  check(
    prose.findings.length === 0,
    "no prose page states a figure the build derives",
    prose.findings.slice(0, 5).join("; "),
  );
  // Exemptions are reported rather than counted, so a page that passes because
  // it is largely exempt does not read the same as a page that passes clean.
  console.log(`        ${prose.exemptions.length} literal-figures exemption(s): ${
    [...new Set(prose.exemptions.map((e) => e.kind))].sort().join(", ") || "none"
  }`);

  // The A+ premise, checked against the data this build rendered.
  //
  // The rule itself lives in lib/premise.mjs so it can be exercised by
  // fixtures: no row has held zero divergence since 2026-08-12, and a guard
  // that can only be tested by waiting for a target to earn A+ is a guard
  // nobody can tell is working.
  const { summary, splits } = await loadPublishedData(out);
  const { guarded, unconfirmed, uncheckable } = checkAPlusPremise(summary, splits);

  check(
    unconfirmed.length === 0,
    "a zero-divergence target fails only on confirmed regional splits",
    unconfirmed.slice(0, 3).join(", "),
  );
  check(
    uncheckable.length === 0,
    "the published data carries the evidence the A+ premise is checked from",
    uncheckable.slice(0, 3).join(", "),
  );
  // On a board where nothing holds zero divergence the premise check has
  // nothing to exercise. That became a real state on 2026-08-12, when the
  // index write-capacity tests (#124) took the last zero-divergence rows, so
  // a quiet pass is the honest verdict; the check re-arms the moment any row
  // returns to zero divergence. The rule itself stays exercised by
  // lib/premise.test.mjs, which does not depend on the board.
  if (guarded === 0) {
    console.log("  ok    the A+ premise check is vacuous: no zero-divergence row on this board");
  }

  // Where a row's letter does not hold in every region, the board and the
  // target page say so (#271). Checked in the rendered pages, against an
  // answer worked out again from the same figures, so it fails if the note
  // stops rendering as well as if it stops being computed. The rule and its
  // fixtures are in lib/regional-note.mjs.
  const regional = expectedRegionalNotes(summary);
  const notePages = [{ path: "index.html", own: null, html: await readFile(join(out, "index.html"), "utf8") }];
  for (const slug of Object.keys(summary?.targets ?? {})) {
    const path = `targets/${slug}/index.html`;
    if (!pages.includes(path)) continue;
    notePages.push({ path, own: slug, html: await readFile(join(out, path), "utf8") });
  }
  const noteProblems = checkRegionalNotes(regional, notePages);
  check(
    regional.scored > 0 && noteProblems.length === 0,
    "a letter that does not hold in every region says so on the board and its target page",
    regional.scored === 0 ? "no scored row to check" : noteProblems.slice(0, 3).join("; "),
  );
  console.log(`        ${regional.scored} scored row(s) checked across ${notePages.length} page(s), ${regional.expected.size} with a regional note: ${[...regional.expected.keys()].join(", ") || "none"}`);

  // ── The disclosure, both ways round ────────────────────────────────────────
  //
  // A project's other builds sit behind a disclosure that starts closed when a
  // build reads the same figures as the one above it. No run the suite has
  // recorded holds a pair that agrees, so on real data that branch never
  // renders and a change breaking it would look exactly like a normal board.
  //
  // So this builds a second, throwaway page from a seeded model
  // (fixtures/board) through the same config, components and filters, and
  // asserts both branches. It is hermetic and it publishes nothing.
  const fixtureOut = await mkdtemp(join(tmpdir(), "paritysuite-fixture-"));
  try {
    execFileSync("npx", ["@11ty/eleventy", "--input", "fixtures/board", "--output", fixtureOut], {
      stdio: ["ignore", "ignore", "inherit"],
      env: { ...process.env, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import ./scripts/no-network.mjs`.trim() },
    });
    const board = await readFile(join(fixtureOut, "board.html"), "utf8");
    // The disclosures in document order: the seeded agreement first, then the
    // build that differs. The "no <details> in between" clause is what keeps
    // this reading the right tag - each row opens with a tier breakdown, and a
    // lazy match happily ran from that one's attributes to this one's summary,
    // which reported the tier disclosure's state under the builds' name.
    const disclosures = [...board.matchAll(/<details([^>]*)>((?:(?!<details)[\s\S])*?)<\/summary>/g)]
      .filter((m) => /Also built for/.test(m[2]))
      .map((m) => ({
        open: /\bopen\b/.test(m[1]),
        names: (m[2].match(/Also built for ([^<]*)/) ?? [, ""])[1].trim(),
        // The whole summary, so an assertion about what it says can be scoped
        // to the disclosure that says it.
        summary: m[2].replace(/<[^>]*>/g, " ").replace(/\s+/g, " "),
      }));

    check(disclosures.length === 2, "the fixture board renders both disclosures", `got ${disclosures.length}`);
    // By name, not by position. The rows are sorted by grade over real
    // committed figures, so indexing assumed Dynoxide keeps sorting above
    // ExtendDB - and a weekly refresh that reversed them would have failed this
    // check for a reason that has nothing to do with disclosures.
    const byName = (needle) => disclosures.find((d) => d.names.includes(needle));
    const agreeing = byName("WebAssembly");
    const differing = byName("SQLite");
    check(
      agreeing && agreeing.open === false,
      "a build reading the same figures starts closed",
      agreeing ? `${agreeing.names} rendered open` : "no disclosure named the agreeing build",
    );
    check(
      differing && differing.open === true,
      "a build reading different figures starts open",
      differing ? `${differing.names} rendered closed` : "no disclosure named the differing build",
    );
    // Scoped to the summary of the disclosure that is actually closed. Asserted
    // page-wide it passed on the words appearing anywhere at all, including
    // inside the open one.
    check(
      /same grade, divergence and coverage/.test(agreeing?.summary ?? ""),
      "a closed disclosure names the three figures it compared",
      agreeing ? `summary read "${agreeing.summary.trim()}"` : "nothing to read",
    );

    // The clause that overrides the figures. A build carried from an earlier
    // run starts open however it reads, because the date qualifying its
    // figures renders inside the disclosure - so a closed one would take the
    // date with it and leave a summary saying the two agree.
    const carriedPage = await readFile(join(fixtureOut, "carried.html"), "utf8");
    const carriedDisclosure = [...carriedPage.matchAll(/<details([^>]*)>((?:(?!<details)[\s\S])*?)Also built for/g)]
      .map((m) => /\bopen\b/.test(m[1]));
    check(
      carriedDisclosure.length === 1 && carriedDisclosure[0] === true,
      "a build carried from an earlier run starts open even when its figures match",
      `${carriedDisclosure.length} disclosure(s), open: ${carriedDisclosure.join(", ") || "none"}`,
    );
    check(
      /last measured/.test(carriedPage),
      "and the date qualifying those figures renders with them",
    );
    // Closed is not withheld: the figures are in the page either way, which is
    // the difference between this design and the fold it replaced.
    for (const slug of ["dynoxide-wasm", "extenddb-sqlite"]) {
      check(
        board.includes(`/targets/${slug}"`),
        `the fixture board carries ${slug}'s own row`,
      );
    }

    // ── A row the suite did not score ────────────────────────────────────────
    //
    // A row with no letter prints no figure and no region count, says so in
    // words beside its dash, and sits below every lettered row. The fixture
    // (fixtures/board/_data/notScored.js) adds a not-scored project and makes
    // one existing build not scored.
    const fixture = await notScoredFixture();
    const notScoredPage = await readFile(join(fixtureOut, "not-scored.html"), "utf8");
    const textOf = (html) => html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
    // Says "not scored" in words from the grade line, and states no cohort.
    const readsNotScored = (html) =>
      /standing-regions[^>]*>not scored</.test(html) || /<span class="font-medium">not scored<\/span>/.test(html);
    const cohortIn = (html) => textOf(html).match(/in (all )?\d+ (of \d+ )?regions?/)?.[0] ?? null;
    const seated = notScoredPage.split(/<li class="rounded-xl/).slice(1).map((li) => ({
      // The row's own markup, up to its builds, so a build's text is not read as the row's.
      html: li.split(/<details[^>]*>\s*<summary[^>]*>[\s\S]*?Also built for/)[0],
      full: li,
      // The display name inside the row's own name link, before any configuration.
      name: (li.match(/data-standing-name="[^"]*"[^>]*>\s*<span[^>]*>\s*<span>([^<]*)</) ?? [, ""])[1],
      chip: (li.match(/grade-chip[^>]*>\s*<span aria-hidden="true">([^<]*)</) ?? [, ""])[1],
      qualifier: (li.match(/grade-chip[\s\S]*?<span class="sr-only">Grade ([^<]*)</) ?? [, ""])[1],
    }));
    // Found by name: real letterless rows may sit below it, since the rule is
    // that lettered rows come first, not that this row comes last.
    const row = seated.find((r) => r.name === fixture.display);
    const rowProblems = [
      !row && `no row named ${fixture.display}`,
      ...partitionProblems(seated),
      row && row.chip !== "–" && `chip "${row.chip}"`,
      row && !/ Grade not scored /.test(textOf(row.html)) && "no screen-reader grade",
      row && !readsNotScored(row.html) && "no visible not scored",
      row && cohortIn(row.html) && `states a cohort: "${cohortIn(row.html)}"`,
      row && /NaN|undefined/.test(textOf(row.html)) && "prints NaN or undefined",
    ].filter(Boolean);
    check(
      seated.length > 1 && rowProblems.length === 0,
      "a not-scored row sits below every lettered row and reads not scored, with no letter, figure or region count",
      `${seated.length} row(s); ${rowProblems.join("; ")}`,
    );
    // A build of a project can be not scored while the project is lettered.
    const build = seated
      .flatMap((r) => r.full.split(/<li class="flex flex-col/).slice(1))
      .find((li) => li.includes(`/targets/${fixture.variant}"`));
    check(
      !!build && readsNotScored(build) && !cohortIn(build) && !/NaN|undefined/.test(textOf(build)),
      "a not-scored build reads not scored, with no region count",
      build ? textOf(build).slice(0, 200) : `no row for ${fixture.variant}`,
    );

    // The per-region intro on a target page, both branches.
    const intro = await readFile(join(fixtureOut, "region-intro.html"), "utf8");
    const introOf = (key) => (intro.match(new RegExp(`data-intro="${key}">([\\s\\S]*?)</section>`)) ?? [, ""])[1];
    const notScoredIntro = introOf("not-scored");
    const letteredIntro = introOf("lettered");
    check(
      /This run is not scored, so no region has/.test(notScoredIntro) && !/The headline is/.test(notScoredIntro) &&
        /The headline is/.test(letteredIntro) && !/This run is not scored/.test(letteredIntro),
      "a target page's per-region intro says a run is not scored instead of naming a headline, and only then",
      `not scored: "${textOf(notScoredIntro).trim().slice(0, 80)}"; lettered: "${textOf(letteredIntro).trim().slice(0, 80)}"`,
    );

    // ── A run with tests that got no answer ─────────────────────────────────
    //
    // The committed data may hold no lettered row with unanswered tests, so
    // the fixture page (fixtures/board/_data/unanswered.js) renders one, built
    // through the publish's own steps, with the target page's components. Each
    // such test counts as a fail: the row keeps its letter, lists its wrong
    // answers and its unanswered tests apart, and says in one line how the two
    // add up to its fails, in the endpoint's counts. A run that got no answer
    // at all stays not scored, with a grey chip, beside it.
    const una = await unansweredFixture();
    const unaPage = await readFile(join(fixtureOut, "unanswered.html"), "utf8");
    // Sliced at the next case's marker: the operations list holds sections of its own.
    const caseOf = (key) => (unaPage.split(`data-case="${key}">`)[1] ?? "").split(/data-case="/)[0];
    const chipOf = (html) => ({
      letter: (html.match(/grade-chip[^"]*grade-([a-z+-]+)[^>]*>\s*<span aria-hidden="true">([^<]*)</) ?? [, "", ""]).slice(1),
    });
    const graded = caseOf("graded");
    const gEnd = una.gradedEndpoint;
    const [gBand, gLetter] = chipOf(graded).letter;
    const gradedProblems = [
      !(unansweredOf(gEnd) > 0) && "the fixture row holds no unanswered test",
      gEnd.grade.letter == null && "the endpoint gives it no letter",
      gLetter !== gEnd.grade.letter && `chip "${gLetter}", endpoint ${gEnd.grade.letter}`,
      (gBand === "none" || !gBand) && `chip band "${gBand}"`,
      ...failCountProblems(graded, gEnd),
      ...tierProblems(graded, gEnd),
      /not scored|NaN|undefined/.test(plainText(graded)) && "reads not scored, NaN or undefined",
      !/id="findings"/.test(graded) && "no list of wrong answers",
      !/id="unanswered"/.test(graded) && "no list of tests that got no answer",
      !/counts as a fail/.test(plainText(graded)) && "the list does not say each counts as a fail",
      /href="\/methodology#not-scored/.test(graded) && "links its unanswered tests to not scored",
    ].filter(Boolean);
    check(
      gradedProblems.length === 0,
      "a run with tests that got no answer keeps its letter and lists both kinds of fail, in counts that add up to the endpoint's",
      `${una.graded.slug}: ${failCountsIn(graded, gEnd.slug)[0] ?? "no fail-count line"}; ${gradedProblems.join("; ")}`,
    );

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
    check(
      refusedProblems.length === 0,
      "a run that got no answer at all stays not scored, with a grey chip and no fail count",
      refusedProblems.join("; "),
    );

    // Real DynamoDB is graded on its own rule: the fixture's change of rule
    // leaves its row at no divergence and full coverage, with nothing counted
    // as unanswered.
    const b = una.baselineEndpoint;
    check(
      b?.baseline && b.divergence.value === 0 && b.coverage.value === 100 && (b.counts.indeterminate ?? 0) === 0,
      "real DynamoDB reads no divergence and full coverage, with no test unanswered",
      JSON.stringify({ divergence: b?.divergence, coverage: b?.coverage, indeterminate: b?.counts?.indeterminate }),
    );

    // The first movement under the current criteria version carries the
    // method-change label, in words a reader sees and a screen reader hears.
    const moved = caseOf("moved");
    const label = (moved.match(/data-method-change[^>]*>([^<]*)</) ?? [, ""])[1].trim();
    check(
      label === "method changed" && moved.includes(`criteria version ${una.moved.movement.method.version} took effect between these runs`) &&
        !/data-method-change/.test(refusedHtml),
      "a movement across the criteria version's date says the method changed, and a row without one does not",
      `label "${label}"`,
    );

    // The nonzero case, built from raw results carrying the probe marker: the
    // row and the run point each say how many tests were skipped because the
    // target crashed on its probe, in the endpoint's count, and a row without
    // any says nothing.
    const pf = await probeFaultFixture();
    const pfPage = await readFile(join(fixtureOut, "probe-fault.html"), "utf8");
    const pfCase = (key) => (pfPage.split(`data-case="${key}">`)[1] ?? "").split("</p>")[0];
    const pfProblems = [
      !(pf.marked > 0) && "the fixture marked no test",
      pf.crashed.endpoint?.counts?.skippedOnFault !== pf.marked && `endpoint counts ${pf.crashed.endpoint?.counts?.skippedOnFault}, fixture marked ${pf.marked}`,
      pf.clean.endpoint?.counts?.skippedOnFault !== 0 && "the clean row's endpoint counts some",
      ...probeFaultPageProblems(pfCase("crashed-current"), pf.marked).map((p) => `row: ${p}`),
      ...probeFaultPageProblems(pfCase("crashed-point"), pf.marked).map((p) => `run point: ${p}`),
      ...probeFaultPageProblems(pfCase("clean-current"), 0).map((p) => `clean row: ${p}`),
      ...probeFaultPageProblems(pfCase("clean-point"), 0).map((p) => `clean run point: ${p}`),
    ].filter(Boolean);
    check(
      pfProblems.length === 0,
      "a run whose probe crashed says how many tests that skipped, beside coverage, and a run without one does not",
      pfProblems.join("; "),
    );
  } catch (err) {
    // A fixture that cannot be built from the data is a failure of this gate,
    // named, not an abort that leaves the checks after it unreported.
    check(false, "the board fixtures build from the committed data", String(err?.message ?? err).split("\n")[0]);
  } finally {
    await rm(fixtureOut, { recursive: true, force: true });
  }
} finally {
  // Only clean up a directory this script made. In --built mode `out` is the
  // caller's, and the deploy is about to sync it to the bucket.
  if (!builtAt) await rm(out, { recursive: true, force: true });
}

if (failures.length) {
  console.error(`\n${failures.length} build check(s) failed:\n${failures.map((f) => `  - ${f}`).join("\n")}\n`);
  process.exit(1);
}
console.log("\nAll build checks passed.\n");
