// The real site settings, so a fixture page rendering a component that links
// to the suite's source (the findings and no-answer lists) reads the same
// values the site does.
import { readFile } from "node:fs/promises";

export default async function () {
  return JSON.parse(await readFile(new URL("../../../src/_data/site.json", import.meta.url), "utf8"));
}
