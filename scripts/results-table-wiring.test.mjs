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

const steps = loadYaml(readFileSync('.github/workflows/results-table.yml', 'utf8')).jobs.update
  .steps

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

  it('runs them before anything is committed or pushed', () => {
    expect(tooling).toBeLessThan(indexOf('a commit step', runs('git commit')))
    expect(tooling).toBeLessThan(indexOf('a push step', runs('git push')))
  })

  it('lets a failure stop the job', () => {
    expect(step['continue-on-error'], 'the tooling step must not continue on error').toBeFalsy()
    expect(step.run).not.toMatch(/\|\|\s*true/)
  })

  it('keeps the push token out of reach of the dependency code they run', () => {
    // npm ci and the tests execute third-party code, and the bot token can push
    // to main, so the checkout must not leave it in .git/config. The commit step
    // sets it on the remote itself, after every step that runs that code.
    const checkout = steps[indexOf('a checkout step', (s) => String(s.uses).startsWith('actions/checkout@'))]
    expect(checkout.with['persist-credentials']).toBe(false)
    const commit = steps[indexOf('a commit step', runs('git commit'))]
    expect(commit.run).toContain('git remote set-url origin "https://x-access-token:${BOT_TOKEN}@')
    expect(commit.env?.BOT_TOKEN).toBe('${{ steps.app-token.outputs.token }}')
  })

  it('runs them whenever the board is published', () => {
    // The step must run under the same condition as the commit, or a skipped
    // test step leaves the commit ungated.
    const commit = steps[indexOf('a commit step', runs('git commit'))]
    expect(step.if).toBe(commit.if)
  })
})
