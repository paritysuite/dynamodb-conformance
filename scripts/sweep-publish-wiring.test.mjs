import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { load as loadYaml } from 'js-yaml'

// The sweep commits registry/regions.json to main, and the published board is
// derived from that record: the observed set is the denominator of every
// target's Regions column, and admitting or dropping a region can move a
// target's headline region and so its grade. All three paths sit in
// conformance.yml's paths-ignore, so the sweep's push starts no conformance
// run and results-table.yml - which only publishes off one - never fires. If
// the sweep records health without rebuilding the board, nothing else will,
// and the freshness tests in the cheap gate hold main red until an unrelated
// merge happens to refresh it.
//
// The freshness tests catch that only once a bad sweep has already landed.
// These assertions are what make the wiring itself loud, in the same spirit as
// registry-wiring.test.mjs: prose identity joined across artefacts, asserted
// here rather than discovered in production a week later.

const workflow = readFileSync('.github/workflows/sweep.yml', 'utf8')

// The commit step, isolated so an occurrence of any of these strings elsewhere
// in the file cannot satisfy the ordering assertions below.
const step = (() => {
  const start = workflow.indexOf('- name: Commit the region health record')
  expect(start, 'sweep.yml no longer has a "Commit the region health record" step').toBeGreaterThan(
    -1,
  )
  const next = workflow.indexOf('\n  cleanup:', start)
  return workflow.slice(start, next === -1 ? undefined : next)
})()

// Comments stripped before any ordering is asserted. This step explains itself
// at length, and prose that quotes a command it is describing would otherwise
// satisfy - or, worse, silently invert - an ordering assertion about the code.
const code = step
  .split('\n')
  .filter((line) => !line.trim().startsWith('#'))
  .join('\n')

// Presence is asserted on every lookup, so an ordering check cannot pass
// vacuously. `expect(at(a)).toBeLessThan(at(b))` reads as a claim about order,
// but a deleted `a` indexes to -1 and satisfies it against any b - so the
// assertion guarding a line goes green precisely when that line is removed,
// which is the regression it exists to catch.
const at = (needle) => {
  const index = code.indexOf(needle)
  expect(index, `sweep.yml's commit step no longer contains \`${needle}\``).toBeGreaterThan(-1)
  return index
}

describe('the sweep publishes the board it derives from the health record', () => {
  it('regenerates the table and the badges', () => {
    expect(at('node scripts/summarise.mjs --write')).toBeGreaterThan(-1)
    expect(at('node scripts/badges.mjs')).toBeGreaterThan(-1)
  })

  it('regenerates after staging the record and before committing', () => {
    expect(at('git add registry/regions.json')).toBeLessThan(at('node scripts/summarise.mjs'))
    expect(at('node scripts/badges.mjs')).toBeLessThan(at('git commit'))
  })

  it('stages the board before the commit, not after it', () => {
    // Presence alone is not the invariant. Staging that lands after the commit
    // leaves the board staged-but-never-committed, which pushes nothing and
    // reads, in the diff, exactly like staging that works.
    expect(at('git add README.md results')).toBeLessThan(at('git commit'))
  })

  it('regenerates before deciding there is nothing to commit', () => {
    // The early exit must not gate regeneration, or the run that most needs a
    // rebuild - a hand re-run after a degraded run, whose health record comes
    // out byte-identical - is the one run that skips it.
    expect(at('node scripts/summarise.mjs --write')).toBeLessThan(
      at('if git diff --staged --quiet; then'),
    )
  })

  it('commits the record even when regeneration fails', () => {
    // The step runs under `bash -e` and both scripts refuse to publish rather
    // than publish something wrong, so an unguarded invocation between the
    // staging and the commit would end the step with the record uncommitted -
    // losing a week of health for a board the next run could have rebuilt.
    const guarded =
      /if node scripts\/summarise\.mjs --write && node scripts\/badges\.mjs && npm run test:tooling; then/.test(
        code,
      )
    expect(guarded, 'regeneration must be guarded so a throw cannot skip the commit').toBe(true)
    expect(at('::warning title=Board')).toBeGreaterThan(-1)
    // A half-written board (publish() splices README before writing the
    // summary) must be discarded rather than committed beside the record.
    expect(at('git checkout -- README.md results')).toBeGreaterThan(-1)
  })

  it('runs the tooling tests on the rebuilt board, and drops a board they fail', () => {
    // results-table.yml runs them before it publishes a board, and this path
    // publishes one too. They sit inside the regeneration guard, so a failure
    // takes the branch that discards README.md and results/ and commits the
    // record alone, and nothing they failed is staged.
    const guard = at('if node scripts/summarise.mjs --write && node scripts/badges.mjs && npm run test:tooling; then')
    expect(guard).toBeLessThan(at('git add README.md results'))
    const detect = loadYaml(workflow).jobs.detect
    const ci = detect.steps.findIndex((s) => s.run === 'npm ci')
    const commit = detect.steps.findIndex((s) => s.name === 'Commit the region health record')
    expect(ci, 'detect no longer installs dependencies').toBeGreaterThan(-1)
    expect(ci).toBeLessThan(commit)
  })

  it('clears a conflicted rebase before each push retry', () => {
    // Every later `git pull --rebase` refuses while a rebase is in progress,
    // so without this the second and third attempts are dead on arrival.
    const pushJob = loadYaml(workflow).jobs['push-health']
    expect(pushJob, 'sweep.yml no longer has a push-health job').toBeDefined()
    const push = (pushJob.steps ?? []).find((s) => /git push/.test(s.run ?? ''))
    expect(push, 'push-health no longer has a step that pushes').toBeDefined()
    const pushCode = push.run
      .split('\n')
      .filter((line) => !line.trim().startsWith('#'))
      .join('\n')
    const abort = pushCode.indexOf('git rebase --abort')
    expect(abort, 'the push step no longer aborts a conflicted rebase').toBeGreaterThan(-1)
    expect(abort).toBeLessThan(pushCode.indexOf('git rebase origin/main'))
  })

  it('pushes the health record alone once main has moved past the board it tested', () => {
    // The board was rebuilt and passed the tooling tests on BASE. Landing it on
    // a main that moved since would publish a board nothing tested there, so
    // each attempt fetches main first and, if it moved, drops README.md and
    // results/ before rebasing onto exactly what it fetched.
    const push = loadYaml(workflow).jobs['push-health'].steps.find((s) => /git push/.test(s.run ?? ''))
    const pushCode = push.run
      .split('\n')
      .filter((line) => !line.trim().startsWith('#'))
      .join('\n')
    const at = (needle) => {
      const i = pushCode.indexOf(needle)
      expect(i, `push-health no longer contains \`${needle}\``).toBeGreaterThan(-1)
      return i
    }
    const fetch = at('git fetch origin main')
    const moved = at('if [ "$(git rev-parse origin/main)" != "$BASE" ]')
    const drop = at('git restore --source=HEAD^ --staged --worktree -- README.md results')
    const rebase = at('git rebase origin/main')
    const push_ = at('git push')
    expect(fetch).toBeLessThan(moved)
    expect(moved).toBeLessThan(drop)
    expect(drop).toBeLessThan(rebase)
    expect(rebase).toBeLessThan(push_)
    expect(pushCode).not.toContain('git pull')
  })

  it('pushes whatever the detect job committed, even when that job went red or timed out', () => {
    // The commit step runs under always() so a failed confirmation tail cannot
    // lose the record, and the push has to follow it there. GitHub does not
    // document job outputs for a failed or timed-out job, so nothing crosses
    // as one: the push decides from the artifact and reads the base from it.
    const doc = loadYaml(workflow)
    const pushJob = doc.jobs['push-health']
    expect(pushJob.needs).toBe('detect')
    expect(pushJob.if).toMatch(/^always\(\) && /)
    expect(JSON.stringify(pushJob)).not.toContain('needs.detect.outputs')
    expect(doc.jobs.detect.outputs).toBeUndefined()

    const find = pushJob.steps[0]
    expect(find.id).toBe('find')
    // This attempt's artifact only, exactly one of it, and downloaded by the
    // id the listing gave.
    expect(find.run).toContain('artifacts?name=health-commit-${attempt}')
    expect(find.run).toMatch(/elif \[ "\$found" != "1" \]; then[\s\S]*exit 1/)
    // After a re-run of failed jobs, the newest attempt in which detect ran.
    expect(find.run).toContain('for n in $(seq "$GITHUB_RUN_ATTEMPT" -1 1); do')
    expect(find.run).toContain('"$runs/attempts/$n/jobs?per_page=100"')
    // Detect counts as having run in attempt n only when its job there has
    // run_attempt n: re-running failed jobs can list a job carried over from
    // an earlier attempt, and that job keeps the earlier number.
    expect(find.run).toContain(
      `q=".jobs | map(select(.name == \\"${doc.jobs.detect.name}\\" and .run_attempt == $n)) | length"`,
    )
    expect(find.run).toMatch(/if \[ "\$ran" != "0" \]; then\s*attempt="\$n"\s*break/)
    // A job without a numeric run_attempt stops the step instead of reading
    // as "detect did not run here".
    expect(find.run).toContain(`numbered=$(gh api "$jobs" --jq '[.jobs[].run_attempt | numbers] | length')`)
    expect(find.run).toMatch(/if \[ "\$all" != "\$numbered" \]; then\s*echo "::error[^\n]*\n\s*exit 1/)
    expect(find.run).toMatch(/if \[ "\$DETECT_RESULT" != "success" \]; then\s*echo "::warning/)
    expect(find.env.DETECT_RESULT).toBe('${{ needs.detect.result }}')
    const download = pushJob.steps.find((s) => String(s.uses).startsWith('actions/download-artifact@'))
    expect(download.with['artifact-ids']).toBe('${{ steps.find.outputs.id }}')
    expect(download.with.name).toBeUndefined()
    for (const step of pushJob.steps.slice(1)) {
      expect(step.if, `${step.name ?? step.uses} runs whether or not there is a commit`).toBe(
        "steps.find.outputs.found == '1'",
      )
    }
    const upload = doc.jobs.detect.steps.find((s) => s.name === 'Upload the health commit')
    expect(upload.if).toMatch(/^always\(\) && /)
    expect(upload.with.path).toContain('/health/base')
    expect(upload.with.name).toBe('health-commit-${{ github.run_attempt }}')
    expect(at('git bundle create')).toBeGreaterThan(at('git commit'))
    expect(at('git rev-parse origin/main > "$RUNNER_TEMP/health/base"')).toBeGreaterThan(at('git commit'))
  })
})
