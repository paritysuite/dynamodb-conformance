// What the build check reads a not-scored statement against: the row as the
// data endpoints publish it. Every figure in a statement is parsed back out of
// the built page and compared with the endpoint, so a sentence that drifts
// from the JSON, or from the lists printed under it, fails the build rather
// than reading plausibly.

const fmt = (n) => n.toLocaleString("en-GB");
const num = (s) => Number(String(s).replace(/,/g, ""));
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const tests = (n) => (n === 1 ? "test" : "tests");

// Page text and attribute values as a reader hears them. A tag is a word
// break, except before punctuation or after an opening bracket, where the
// link that ends "got no answer" would otherwise read "got no answer , so".
export const plainText = (h) =>
  h
    .replace(/<[^>]*>/g, " ")
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .replace(/ ([,.;:)])/g, "$1")
    .replace(/\( /g, "(")
    .trim();

// The text of every element carrying data-not-scored="<slug>".
export const statedIn = (html, slug) =>
  [...html.matchAll(new RegExp(`<(\\w+)[^>]*data-not-scored="${escRe(slug)}"[^>]*>([\\s\\S]*?)</\\1>`, "g"))].map((m) => plainText(m[2]));

// Why an endpoint row has no letter: "run" when the run got no answer as a
// whole (nothing passed, failed or was skipped, or nothing was recorded),
// "none" when it implements none of the suite, "unlettered" when it answered
// some tests and still has no letter (which the rule never allows, since a
// test that got no answer counts as a fail), or null when it is lettered or
// is the baseline.
export function kindOf(t) {
  if (t.baseline || t.grade?.letter != null) return null;
  const c = t.counts;
  const answered = c.passed + c.failed + c.skipped;
  if (answered === 0) return "run";
  if (c.passed + c.failed === 0 && !(unansweredOf(t) > 0)) return "none";
  return "unlettered";
}

export const unansweredOf = (t) => t.counts.indeterminate ?? t.counts.total - t.counts.passed - t.counts.failed - t.counts.skipped;

const RUN = "Not scored: the run got no answer, so the suite gives no letter or figures for it.";

// Everything wrong with a page's statements for a row, as short notes; empty
// when the page says exactly what the endpoint counts.
export function statementProblems(sentences, t) {
  const kind = kindOf(t);
  if (!kind) return sentences.length ? ["states a not-scored sentence for a row that is scored"] : [];
  if (kind === "unlettered") return [`answered ${t.counts.passed + t.counts.failed + t.counts.skipped} tests and has no letter`];
  if (sentences.length !== 1) return [`${sentences.length} statements, wanted 1`];
  const [s] = sentences;
  if (kind === "run") return s === RUN ? [] : [`"${s}" is not the run-level statement`];
  const want = `Not scored: it implements none of the suite's ${fmt(t.counts.total)} ${tests(t.counts.total)}.`;
  return s === want ? [] : [`"${s}", wanted "${want}"`];
}

// The line above a graded row's lists that says how its fails divide, parsed:
// "1,120 fails in all: 710 wrong answers and 410 that got no answer."
const FAIL_COUNT = /^([\d,]+) (fails?) in all: ([\d,]+) (wrong answers?) and ([\d,]+) that got no answer\.$/;
export function parseFailCount(s) {
  const m = FAIL_COUNT.exec(s);
  if (!m) return null;
  return { all: num(m[1]), allNoun: m[2], wrong: num(m[3]), wrongNoun: m[4], unanswered: num(m[5]) };
}

// The text of every element carrying data-fail-count="<slug>".
export const failCountsIn = (html, slug) =>
  [...html.matchAll(new RegExp(`<(\\w+)[^>]*data-fail-count="${escRe(slug)}"[^>]*>([\\s\\S]*?)</\\1>`, "g"))].map((m) => plainText(m[2]));

// Everything wrong with a page's fail-count line for a row. A lettered row
// holding a test that got no answer states one line, whose two parts are the
// endpoint's failed and indeterminate counts and add up to its whole; when
// `lists` is given, the parts are also the counts of the two lists under it.
// Any other row states none.
export function failCountProblems(html, t, { lists = true } = {}) {
  const said = failCountsIn(html, t.slug);
  const n = unansweredOf(t);
  if (t.baseline || t.grade?.letter == null || !(n > 0)) return said.length ? [`${said.length} fail-count line(s) for a row with nothing unanswered or no letter`] : [];
  if (said.length !== 1) return [`${said.length} fail-count lines, wanted 1`];
  const p = parseFailCount(said[0]);
  if (!p) return [`"${said[0]}" does not parse`];
  const out = [];
  if (p.wrong !== t.counts.failed) out.push(`says ${p.wrong} wrong, endpoint ${t.counts.failed}`);
  if (p.unanswered !== n) out.push(`says ${p.unanswered} with no answer, endpoint ${n}`);
  if (p.all !== p.wrong + p.unanswered) out.push(`says ${p.all} in all, parts sum to ${p.wrong + p.unanswered}`);
  if (p.allNoun !== (p.all === 1 ? "fail" : "fails") || p.wrongNoun !== (p.wrong === 1 ? "wrong answer" : "wrong answers")) out.push(`"${said[0]}" has the wrong number`);
  if (lists) {
    const listedWrong = divergingTotal(html);
    const listedNone = unansweredListed(html);
    if (p.wrong !== listedWrong) out.push(`says ${p.wrong} wrong, lists ${listedWrong} diverging`);
    if (p.unanswered !== listedNone) out.push(`says ${p.unanswered} with no answer, lists ${listedNone}`);
  }
  return out;
}

// Whether a short form (board cell, variant line, directory entry) states the
// row's count, as a whole number on both sides: "410 of 1,678" is found in
// neither "1,410 of 1,678" nor "410 of 1,6789".
export function shortStates(texts, t) {
  const kind = kindOf(t);
  if (kind !== "run" && kind !== "none") return false;
  const phrase = kind === "run" ? "the run got no answer" : `none of ${fmt(t.counts.total)}`;
  const re = new RegExp(`(?:^|[^\\d,])${escRe(phrase)}(?![\\d,])`);
  const tail = kind === "none" ? /implement/ : /got no answer/;
  return texts.some((x) => re.test(x) && tail.test(x));
}

// Each tier bar a page draws for a row, read back: the tier, the visible
// figure and the words a screen reader hears. Matched on the row's display
// name, so a page holding other rows' bars reads only this row's.
export function tierBars(html, display) {
  const bars = [];
  for (const chunk of html.split('class="tier-metric"').slice(1)) {
    const aria = /role="meter"[^>]*?aria-label="([^"]*)"|aria-label="([^"]*)"[^>]*?role="meter"/.exec(chunk);
    const label = plainText(aria?.[1] ?? aria?.[2] ?? "");
    if (!label.startsWith(`${display} Tier `)) continue;
    const tier = /Tier (\d)/.exec(label.slice(display.length))?.[1];
    const meter = chunk.indexOf('role="meter"');
    const visible = plainText(chunk.slice(chunk.indexOf(">") + 1, chunk.lastIndexOf("<", meter)));
    bars.push({ tier: Number(tier), visible, label });
  }
  return bars;
}

// Everything wrong with a lettered row's tier bars on a page: a tier holding
// a test that got no answer is graded with it as a fail, so its bar shows the
// endpoint's divergence figure and never reads "not scored".
export function tierProblems(html, t) {
  const out = [];
  const bars = tierBars(html, t.display);
  for (const k of [1, 2, 3]) {
    const tier = t.tiers?.[`tier${k}`];
    if (!tier) continue;
    const mine = bars.filter((b) => b.tier === k);
    if (!mine.length) {
      out.push(`no Tier ${k} bar`);
      continue;
    }
    for (const b of mine) {
      if (/not scored|got no answer/.test(b.visible + b.label)) out.push(`Tier ${k} reads "${b.visible}" / "${b.label}"`);
      else if (tier.divergence?.pct && !b.visible.includes(tier.divergence.pct)) out.push(`Tier ${k} shows "${b.visible}", endpoint ${tier.divergence.pct}`);
    }
  }
  return out;
}

// The divergences a target page lists under "Where it falls short": the sum
// of each operation's "N diverging".
export function divergingTotal(html) {
  const at = html.indexOf('id="findings"');
  if (at < 0) return 0;
  const section = html.slice(at, html.indexOf("<h2", at + 1) < 0 ? undefined : html.indexOf("<h2", at + 1));
  return [...section.matchAll(/>([\d,]+) diverging</g)].reduce((n, m) => n + num(m[1]), 0);
}

// The tests a target page lists under "Tests that got no answer": the sum of
// each operation's "N got no answer".
export function unansweredListed(html) {
  const at = html.indexOf('id="unanswered"');
  if (at < 0) return 0;
  const end = html.indexOf("<h2", at + 1);
  const section = html.slice(at, end < 0 ? undefined : end);
  return [...section.matchAll(/>([\d,]+) got no answer</g)].reduce((n, m) => n + num(m[1]), 0);
}
