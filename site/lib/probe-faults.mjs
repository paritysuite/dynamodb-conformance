// Skips that came from a capability probe the target crashed on.
//
// On an emulator, a probe that gets a server fault on two attempts reads as
// "not implemented" and skips the feature's tests (src/probe.ts in the suite).
// They are skips like any other and are scored as skips. The count is shown
// beside coverage so a reader can tell them from a feature the target says it
// does not implement. A row without any shows nothing.

import { formatNumber } from "./numbers.mjs";

/** How many of a row's skips came from a probe it crashed on; 0 when none. */
export function probeFaultSkipsOf(row) {
  const n = row?.skippedOnFault;
  return Number.isInteger(n) && n > 0 ? n : 0;
}

/** The clause shown beside coverage, or "" for a row without any. */
export function probeFaultClause(row) {
  const n = probeFaultSkipsOf(row);
  return n ? `${formatNumber(n)} skipped because the target crashed on its probe` : "";
}

/** Every note on a built page, as { count, text }. */
export function probeFaultNotesIn(html) {
  // The note's own element, to its closing tag: a separator, then the clause.
  return [...String(html ?? "").matchAll(/data-probe-fault-skips="([^"]*)"[^>]*>((?:(?!<\/span><\/span>)[\s\S])*)<\/span><\/span>/g)].map((m) => ({
    count: Number(m[1]),
    text: m[2].replace(/<[^>]*>/g, "").replace(/^\s*·\s*/, "").trim(),
  }));
}

/**
 * What is wrong with a built page's note against the count its endpoint row
 * publishes: none at all on a row without any, otherwise exactly one, with
 * that count, in the published words.
 */
export function probeFaultPageProblems(html, expected) {
  const notes = probeFaultNotesIn(html);
  if (!expected) return notes.length ? [`shows ${notes.length} note(s) for a row with none`] : [];
  if (notes.length !== 1) return [`shows ${notes.length} note(s), wanted 1 for ${expected}`];
  const [{ count, text }] = notes;
  const wanted = probeFaultClause({ skippedOnFault: expected });
  return [
    count !== expected && `count ${count}, endpoint ${expected}`,
    text !== wanted && `reads "${text}", wanted "${wanted}"`,
  ].filter(Boolean);
}

/**
 * The build check over every target and per-run page: each counts the skips a
 * crashed probe caused as its endpoint row does, the target page against
 * latest.json and each per-run page against that run in runs.json, and a row
 * without any shows nothing extra. Returns { ok, label, detail, note }.
 */
export function probeFaultSweep(pageOf, latestTargets, runs) {
  const mismatch = [];
  let pages = 0;
  for (const t of latestTargets) {
    const html = pageOf(`/targets/${t.slug}/index.html`);
    if (html == null || t.baseline) continue;
    pages++;
    for (const p of probeFaultPageProblems(html, t.counts.skippedOnFault)) mismatch.push(`${t.slug}: ${p}`);
  }
  for (const run of runs) {
    for (const t of run.targets) {
      const html = pageOf(`/targets/${t.slug}/${run.id}/index.html`);
      if (html == null || t.baseline) continue;
      pages++;
      for (const p of probeFaultPageProblems(html, t.counts.skippedOnFault)) mismatch.push(`${t.slug} ${run.id}: ${p}`);
    }
  }
  return {
    ok: pages > 0 && mismatch.length === 0,
    label: "target and run pages count the skips a crashed probe caused as their endpoint does, and show nothing where there are none",
    detail: `${pages} page(s) read; ${mismatch.slice(0, 3).join("; ")}`,
    note: `${pages} pages`,
  };
}

/**
 * The build check over the fixture page (fixtures/board/_data/probeFault.js),
 * built from raw results carrying the probe marker, since the committed data
 * may hold none: the row and the run point each say how many tests were
 * skipped because the target crashed on its probe, in the endpoint's count,
 * and a row without any says nothing. `pf` is the fixture's data and `page`
 * the built page.
 */
export function probeFaultFixtureCheck(pf, page) {
  const pfCase = (key) => (page.split(`data-case="${key}">`)[1] ?? "").split("</p>")[0];
  const problems = [
    !(pf.marked > 0) && "the fixture marked no test",
    pf.crashed.endpoint?.counts?.skippedOnFault !== pf.marked && `endpoint counts ${pf.crashed.endpoint?.counts?.skippedOnFault}, fixture marked ${pf.marked}`,
    pf.clean.endpoint?.counts?.skippedOnFault !== 0 && "the clean row's endpoint counts some",
    ...probeFaultPageProblems(pfCase("crashed-current"), pf.marked).map((p) => `row: ${p}`),
    ...probeFaultPageProblems(pfCase("crashed-point"), pf.marked).map((p) => `run point: ${p}`),
    ...probeFaultPageProblems(pfCase("clean-current"), 0).map((p) => `clean row: ${p}`),
    ...probeFaultPageProblems(pfCase("clean-point"), 0).map((p) => `clean run point: ${p}`),
  ].filter(Boolean);
  return {
    ok: problems.length === 0,
    label: "a run whose probe crashed says how many tests that skipped, beside coverage, and a run without one does not",
    detail: problems.join("; "),
  };
}
