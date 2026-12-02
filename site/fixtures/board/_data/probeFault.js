// Two targets for the fixture page that shows the count of skips whose
// capability probe the target crashed on: one with such skips and one
// without. Built from the committed results through the publish's own steps
// (fixtures/not-scored-models.mjs), since no committed run holds any yet.
//
// Nothing here is published. scripts/check-build.mjs builds the page into a
// temporary directory, asserts on it, and throws it away.
import { probeFaultModel } from "../../not-scored-models.mjs";
import { buildLatest } from "../../../lib/dataset.mjs";

export default function () {
  const { model, slug, clean, marked } = probeFaultModel();
  const latest = buildLatest(model, { url: "https://example.test", description: "", dataAttribution: "" }).targets;
  const pt = (s) => model.perTarget[s];
  const lastPoint = (s) => pt(s).series[pt(s).series.length - 1];
  return {
    marked,
    crashed: { slug, current: pt(slug).current, point: lastPoint(slug), endpoint: latest.find((t) => t.slug === slug) },
    clean: { slug: clean, current: pt(clean).current, point: lastPoint(clean), endpoint: latest.find((t) => t.slug === clean) },
  };
}
