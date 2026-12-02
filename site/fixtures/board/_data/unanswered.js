// Targets for the fixture page that shows how a target with unanswered tests
// reads: one graded with unanswered tests in every tier, and one whose run got
// no answer at all. Both are built from the committed results through the
// publish's own steps (fixtures/not-scored-models.mjs), so the counts, lists
// and figures are the ones a real run of that shape produces.
//
// The committed fallback the hermetic build reads predates any run with
// unanswered tests, so without this the build check would hold the target
// page's lists to nothing.
//
// Also one board row whose movement crosses the day the current grading
// criteria took effect, carrying the label that movement gets.
//
// Nothing here is published. scripts/check-build.mjs builds the page into a
// temporary directory, asserts on it, and throws it away.
import { SCENARIOS } from "../../not-scored-models.mjs";
import { METHOD_CHANGE } from "../../../lib/scoring.mjs";
import { buildLatest } from "../../../lib/dataset.mjs";

const pick = (match) => {
  const scenario = SCENARIOS.find(match);
  const { model } = scenario.build();
  const [slug] = [...scenario.unanswered, ...scenario.notScored];
  // The rows as latest.json would publish them, so the build check reads the
  // page against the endpoint, as it does on the real build.
  const latest = buildLatest(model, { url: "https://example.test", description: "", dataAttribution: "" }).targets;
  return { model, target: model.perTarget[slug], endpoint: latest.find((t) => t.slug === slug), baseline: latest.find((t) => t.baseline) };
};

export default function () {
  const graded = pick((s) => s.mixed);
  const refused = pick((s) => s.name === "an existing project not scored at run level");
  return {
    runId: graded.model.latest.id,
    graded: graded.target,
    gradedEndpoint: graded.endpoint,
    refused: refused.target,
    refusedEndpoint: refused.endpoint,
    baselineEndpoint: graded.baseline,
    // The graded row as the board shows it on the first run under the current
    // criteria.
    moved: { ...graded.target.current, movement: { ...graded.target.current.movement, state: "regressed", arrow: "▲", delta: 1, deltaLabel: "+1.0pp", deltaReading: "1.0pp more", label: "diverged 1.0 percentage points more", method: { ...METHOD_CHANGE } } },
  };
}
