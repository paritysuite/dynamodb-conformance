import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { load as loadYaml } from 'js-yaml'

// results-table.yml commits the regenerated board to main, and the site and
// badges publish from it. The tooling tests are the check that the scoring and
// summary code produced a board that holds together, so they have to run in
// that job, on that tree, before the commit. ci.yml runs them too, but only on
// the bot's commit after it has reached main.
//
// Same idiom as measured-ref-wiring.test.mjs: every lookup asserts presence
// first, so an ordering assertion cannot pass because a step was deleted.

const workflow = loadYaml(readFileSync('.github/workflows/results-table.yml', 'utf8'))
const steps = workflow.jobs.update.steps
const publish = workflow.jobs.publish

const indexOf = (description, predicate) => {
  const index = steps.findIndex(predicate)
  expect(index, `results-table.yml no longer has ${description}`).toBeGreaterThan(-1)
  return index
}

const runs = (needle) => (step) => typeof step.run === 'string' && step.run.includes(needle)

describe('the results table is not published past failing tooling tests', () => {
  const tooling = indexOf('a step running the tooling tests', runs('npm run test:tooling'))
  const step = steps[tooling]

  it('installs dependencies before running them', () => {
    expect(indexOf('an `npm ci` step', runs('npm ci'))).toBeLessThan(tooling)
  })

  it('runs them on the regenerated board', () => {
    expect(indexOf('the table regeneration', runs('node scripts/summarise.mjs --write'))).toBeLessThan(
      tooling,
    )
    expect(indexOf('the badge regeneration', runs('node scripts/badges.mjs'))).toBeLessThan(
      tooling,
    )
  })

  it('runs them before anything is committed, and the commit is only pushed from the job after', () => {
    expect(tooling).toBeLessThan(indexOf('a commit step', runs('git commit')))
    expect(steps.some(runs('git push')), 'the update job pushes').toBe(false)
    expect(publish.needs).toBe('update')
    expect(publish.if).toBe("needs.update.outputs.committed == 'true'")
    expect(publish.steps.some(runs('git push')), 'the publish job no longer pushes').toBe(true)
  })

  it('lets a failure stop the job', () => {
    expect(step['continue-on-error'], 'the tooling step must not continue on error').toBeFalsy()
    expect(step.run).not.toMatch(/\|\|\s*true/)
  })

  it('keeps the bot key out of the job that runs the dependency code', () => {
    // npm ci and the tests execute third-party code, so the job that runs them
    // never references the key. The commit crosses to the publish job as a
    // bundle, and that job sets the token on the remote itself.
    expect(JSON.stringify(workflow.jobs.update)).not.toMatch(/RESULTS_BOT_PRIVATE_KEY|create-github-app-token/)
    const commit = steps[indexOf('a commit step', runs('git commit'))]
    expect(commit.run).toMatch(/git commit[\s\S]*git bundle create[\s\S]*echo "committed=true"/)
    const push = publish.steps.find(runs('git push'))
    expect(push.run).toContain('git remote set-url origin "https://x-access-token:${BOT_TOKEN}@')
    expect(push.env?.BOT_TOKEN).toBe('${{ steps.app-token.outputs.token }}')
  })

  it('refuses a board when main moved at all after the tests ran', () => {
    // The tests ran on the board as built on BASE. Any commit on main since,
    // README.md and results/ included, would combine with the board into a
    // tree they never saw, so the push stops and asks for a fresh dispatch
    // rather than rebasing.
    const push = publish.steps.find(runs('git push'))
    const body = push.run.replace(/^\s*#.*$/gm, '')
    expect(body).not.toContain('git pull')
    expect(body).not.toContain('rebase')
    const fetch = body.indexOf('git fetch origin main')
    const refusal = body.indexOf('if [ "$(git rev-parse origin/main)" != "$BASE" ]; then', fetch)
    const pushAt = body.indexOf('if git push; then pushed=1; break; fi')
    expect(fetch, 'main is no longer fetched before the push').toBeGreaterThan(-1)
    expect(refusal).toBeGreaterThan(fetch)
    expect(pushAt).toBeGreaterThan(refusal)
    const branch = body.slice(refusal, pushAt)
    expect(branch).toMatch(/echo "::error title=Results table::[^"]*Dispatch Update Results Table again/)
    expect(branch).toMatch(/exit 1\s*fi\s*$/)
    // The loop is the only place the push happens, and it sits after the
    // check on every attempt.
    expect(body.indexOf('for i in 1 2 3; do')).toBeLessThan(fetch)
  })

  it('reports a board they refuse on the scheduled-red issue, with the way back', () => {
    // A refused board leaves a draft release unpublished and the next weekly
    // cut refused, so the failure has to reach a person the day it happens.
    const report = workflow.jobs['report-refused']
    expect(report, 'results-table.yml no longer reports a refused board').toBeDefined()
    expect(report.needs).toEqual(['update', 'publish'])
    expect(report.if).toBe(
      "failure() && (needs.update.result == 'failure' || needs.publish.result == 'failure')",
    )
    // Issues and nothing else: no contents write, no key, no repository code.
    expect(report.permissions).toEqual({ actions: 'read', issues: 'write' })
    const text = JSON.stringify(report)
    expect(text).not.toMatch(/RESULTS_BOT_PRIVATE_KEY|create-github-app-token|actions\/checkout|npm |node /)
    expect(report.steps).toHaveLength(1)
    const run = report.steps[0].run
    // It looks for the tooling step by the name the update job gives it.
    expect(run).toContain(`select(.name == "${step.name}" and .conclusion == "failure")`)
    expect(run).toMatch(/if \[ "\$failed" = "0" \]; then[\s\S]*?exit 0\s*fi/)
    expect(run).toContain('$RUN_URL')
    expect(report.steps[0].env.RUN_URL).toContain('${{ github.run_id }}')
    expect(run).toContain('dispatch **Update Results Table** with run_id set to $rid')
    expect(run).toContain('--label scheduled-red')
    expect(run.indexOf('gh issue comment')).toBeGreaterThan(-1)
    expect(run.indexOf('gh issue create')).toBeGreaterThan(-1)
    // A board the publish job refused, most often because main moved after
    // the build, stalls the release the same way, and its way back is the
    // same dispatch again.
    expect(report.steps[0].env.PUBLISH_RESULT).toBe('${{ needs.publish.result }}')
    const publishBranch = run.slice(
      run.indexOf('if [ "$PUBLISH_RESULT" = "failure" ]; then'),
      run.indexOf('else', run.indexOf('if [ "$PUBLISH_RESULT" = "failure" ]; then')),
    )
    expect(run.indexOf('if [ "$PUBLISH_RESULT" = "failure" ]; then')).toBeGreaterThan(-1)
    expect(publishBranch).toContain('dispatch **Update Results Table** again with run_id set to $rid')
    expect(publishBranch).toContain('$RUN_URL')
  })

  it('runs them whenever the board is published', () => {
    // The step must run under the same condition as the commit, or a skipped
    // test step leaves the commit ungated.
    const commit = steps[indexOf('a commit step', runs('git commit'))]
    expect(step.if).toBe(commit.if)
  })
})
