import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { load as loadYaml } from 'js-yaml'

// The re-run of unanswered tests is a step in every emulator job, between the
// suite run and record-version.sh. Nothing else notices if a job lacks it: the
// job stays green and its unanswered tests count as fails without the second
// go every other emulator got. Nor if the step cannot see the target: without
// DYNAMODB_ENDPOINT it decides this is not an emulator run and does nothing,
// and without CONFORMANCE_TARGET it reads the scratch results file instead.
//
// In the idiom of measured-ref-wiring.test.mjs: every lookup asserts presence
// first, so deleting the thing a test guards turns it red rather than vacuous.

const workflow = loadYaml(readFileSync('.github/workflows/conformance.yml', 'utf8'))
const RUN = 'Run conformance suite'
const RERUN = 'node scripts/rerun-unanswered.mjs'

// An emulator job runs the suite under a step with this name; the real-AWS
// jobs name theirs differently and never point the suite at an endpoint.
const emulatorJobs = Object.entries(workflow.jobs).filter(([, job]) =>
  (job.steps ?? []).some((s) => s.name === RUN),
)

const indexOf = (steps, test) => steps.findIndex(test)
const isRerun = (s) => String(s.run ?? '').trim() === RERUN
const isRecordVersion = (s) => String(s.run ?? '').includes('scripts/record-version.sh')

// What a step sees of a variable: its own env, the job's, the workflow's, or
// a value an earlier step wrote to $GITHUB_ENV. A write is recognised by the
// variable's name beside GITHUB_ENV in the step's own script, or by a
// bring-up script that the step runs and that writes it there.
function suppliedEarlier(steps, before, name) {
  return steps.slice(0, before).some((s) => {
    const run = String(s.run ?? '')
    if (run.includes('GITHUB_ENV') && new RegExp(`(^|[^\\w])${name}=`).test(run)) return true
    const script = /\.\/(scripts\/[\w.-]+\.sh)/.exec(run)?.[1]
    if (!script) return false
    const text = readFileSync(script, 'utf8')
    return text.includes('GITHUB_ENV') && new RegExp(`emit ${name}\\b`).test(text)
  })
}

function sees(job, steps, at, name) {
  return (
    steps[at].env?.[name] !== undefined ||
    job.env?.[name] !== undefined ||
    workflow.env?.[name] !== undefined ||
    suppliedEarlier(steps, at, name)
  )
}

describe('every emulator job re-runs its unanswered tests once', () => {
  it('finds the emulator jobs', () => {
    // Fourteen today. Asserted as a floor, so the per-job checks below cannot
    // pass by iterating an empty list after a rename.
    expect(emulatorJobs.length).toBeGreaterThanOrEqual(14)
  })

  it('leaves the real-AWS jobs alone', () => {
    for (const [name, job] of Object.entries(workflow.jobs)) {
      if (emulatorJobs.some(([n]) => n === name)) continue
      expect((job.steps ?? []).some(isRerun), `${name} runs against real AWS and must not re-run`).toBe(false)
    }
  })

  describe.each(emulatorJobs.map(([name]) => name))('%s', (name) => {
    const job = workflow.jobs[name]
    const steps = job.steps
    const run = indexOf(steps, (s) => s.name === RUN)
    const rerun = indexOf(steps, isRerun)
    const record = indexOf(steps, isRecordVersion)

    it('has the step between the suite run and record-version.sh', () => {
      expect(rerun, `${name} has no "${RERUN}" step`).toBeGreaterThan(-1)
      expect(record, `${name} no longer runs record-version.sh`).toBeGreaterThan(-1)
      expect(rerun).toBeGreaterThan(run)
      expect(rerun).toBeLessThan(record)
    })

    it('cannot fail the job, and is bounded', () => {
      expect(steps[rerun]?.['continue-on-error']).toBe(true)
      expect(steps[rerun]?.['timeout-minutes']).toBeGreaterThan(0)
    })

    it('can see CONFORMANCE_TARGET and DYNAMODB_ENDPOINT', () => {
      expect(rerun).toBeGreaterThan(-1)
      expect(sees(job, steps, rerun, 'CONFORMANCE_TARGET'), `${name}'s re-run step cannot see CONFORMANCE_TARGET`).toBe(true)
      expect(sees(job, steps, rerun, 'DYNAMODB_ENDPOINT'), `${name}'s re-run step cannot see DYNAMODB_ENDPOINT`).toBe(true)
    })

    it('restates every variable the suite run step sets, with the same value', () => {
      expect(rerun).toBeGreaterThan(-1)
      const runEnv = steps[run].env ?? {}
      expect(Object.keys(runEnv)).toContain('CONFORMANCE_TARGET')
      expect(steps[rerun].env ?? {}).toEqual(runEnv)
    })

    it('knows when the job started, from a step before the suite runs', () => {
      expect(rerun).toBeGreaterThan(-1)
      expect(suppliedEarlier(steps, run, 'CONFORMANCE_JOB_STARTED_AT'), `${name} never records when it started`).toBe(true)
    })
  })
})
