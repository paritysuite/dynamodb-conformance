import { readdirSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { load as loadYaml } from 'js-yaml'

// actions/checkout writes its token into .git/config unless told not to, and
// most jobs here run third-party code after checking out: `npm ci` runs each
// dependency's lifecycle scripts, and `node scripts/...` imports node_modules.
// So every checkout sets `persist-credentials: false`, and a step that has to
// push brings its own freshly minted token, set on the remote only once
// nothing else in the job will run dependency code (or passed by explicit URL,
// as release.yml does).
//
// What this cannot see: git calls made inside scripts, reusable workflows or
// composite actions. None of those reach the network today.
//
// Same idiom as the other wiring tests: every lookup asserts presence, and the
// number of things checked is pinned, so a selector that stops matching goes
// red rather than passing over nothing.

const dir = '.github/workflows'
const workflows = readdirSync(dir)
  .filter((file) => /\.ya?ml$/.test(file))
  .sort()
  .map((file) => {
    const text = readFileSync(`${dir}/${file}`, 'utf8')
    return { file, text, doc: loadYaml(text) }
  })

// The jobs that push. A new one has to be added here on purpose, so the rules
// below are known to have been applied to it.
const PUSHING_JOBS = [
  'conformance.yml / capture-cross-region',
  'release.yml / release',
  'results-table.yml / update',
  'sweep.yml / detect',
]

const isComment = (line) => line.trim().startsWith('#')

// A step's shell, without comment lines and with `\` continuations joined, so
// prose quoting a command cannot satisfy an assertion and a command split over
// lines reads as one.
const code = (step) =>
  String(step.run ?? '')
    .split('\n')
    .filter((line) => !isComment(line))
    .join('\n')
    .replace(/\\\n\s*/g, ' ')

const lines = (step) => code(step).split('\n')
const RUNS_DEPENDENCY_CODE = /(^|[\s;&|(`])(node|npm|npx)\s/
const GIT_NETWORK = /\bgit\s+(push|pull)\b/
const SET_URL = /git remote set-url origin\s+"?https:\/\/x-access-token:\$\{?(\w+)\}?@/
const EXPLICIT_URL = /\bgit\s+(push|pull)\b.*https:\/\/x-access-token:\$\{?(\w+)\}?@/
const MINTED = /^\$\{\{\s*steps\.([\w-]+)\.outputs\.token\s*\}\}$/
const CREDENTIAL = /secrets\.|\btoken\b/i

const holdsMintedToken = (step) =>
  Object.values(step.env ?? {}).some((value) => /steps\.[\w-]+\.outputs\.token/.test(String(value)))

const isCheckout = (step) => typeof step.uses === 'string' && step.uses.startsWith('actions/checkout@')

const jobs = workflows.flatMap(({ file, doc }) =>
  Object.entries(doc.jobs ?? {}).map(([id, job]) => ({
    name: `${file} / ${id}`,
    file,
    job,
    steps: job.steps ?? [],
  })),
)

const lastIndex = (array, predicate) => {
  for (let i = array.length - 1; i >= 0; i--) if (predicate(array[i])) return i
  return -1
}

describe('the selectors match what is in the workflows', () => {
  it.each(workflows.map((w) => [w.file, w]))('%s: every checkout is parsed', (_, { file, text }) => {
    const inText = text
      .split('\n')
      .filter((line) => !isComment(line) && /^\s*(-\s+)?uses:\s*actions\/checkout@/.test(line)).length
    const parsed = jobs
      .filter((j) => j.file === file)
      .flatMap((j) => j.steps)
      .filter(isCheckout).length
    expect(inText, `${file} has no checkout, so nothing below was checked`).toBeGreaterThan(0)
    expect(parsed, `${file}: parsed ${parsed} checkouts, the text has ${inText}`).toBe(inText)
  })

  it('checks every checkout and every push in the workflows', () => {
    const checkouts = jobs.flatMap((j) => j.steps).filter(isCheckout).length
    const pushing = jobs
      .filter((j) => j.steps.some((s) => GIT_NETWORK.test(code(s))))
      .map((j) => j.name)
      .sort()
    const holding = jobs.flatMap((j) => j.steps).filter(holdsMintedToken).length
    // 38 checkouts across the seven workflows, four jobs that push, and eight
    // steps handed a minted token.
    expect(checkouts).toBe(38)
    expect(pushing).toEqual(PUSHING_JOBS)
    expect(holding).toBe(8)
  })
})

describe('no checkout leaves its token in .git/config', () => {
  it.each(jobs.filter((j) => j.steps.some(isCheckout)).map((j) => [j.name, j]))('%s', (name, { steps }) => {
    const persisting = steps
      .map((step, index) => [step, index + 1])
      .filter(([step]) => isCheckout(step) && step.with?.['persist-credentials'] !== false)
      .map(([step, number]) => `step ${number} (${step.name ?? step.uses})`)
    expect(
      persisting,
      `${name}: these checkouts must set persist-credentials: false (a boolean)`,
    ).toEqual([])
  })
})

describe('no token or secret sits in workflow- or job-level env', () => {
  it.each(workflows.map((w) => [w.file, w]))('%s', (file, { doc }) => {
    const scopes = [
      [`${file} (workflow env)`, doc.env],
      ...Object.entries(doc.jobs ?? {}).map(([id, job]) => [`${file} / ${id} (job env)`, job.env]),
    ]
    for (const [where, env] of scopes) {
      for (const [key, value] of Object.entries(env ?? {})) {
        expect(
          CREDENTIAL.test(String(value)),
          `${where}: ${key} carries a credential to every step; give it to the step that needs it`,
        ).toBe(false)
      }
    }
  })
})

describe('no step handed a minted token runs dependency code', () => {
  // The token is in the step's environment from its first line, so anything
  // the step runs can read it, whether or not the remote holds it yet.
  it.each(jobs.filter((j) => j.steps.some(holdsMintedToken)).map((j) => [j.name, j]))(
    '%s',
    (name, { steps }) => {
      const offenders = steps
        .filter((step) => holdsMintedToken(step) && RUNS_DEPENDENCY_CODE.test(code(step)))
        .map((step) => step.name ?? step.run.split('\n')[0])
      expect(offenders, `${name}: these steps hold a minted token and run node, npm or npx`).toEqual([])
    },
  )
})

describe('a step that pushes brings its own token, after any dependency code', () => {
  it.each(jobs.filter((j) => PUSHING_JOBS.includes(j.name)).map((j) => [j.name, j]))(
    '%s',
    (name, { steps }) => {
      const pushSteps = steps.filter((s) => GIT_NETWORK.test(code(s)))
      expect(pushSteps.length, `${name} no longer has a step that pushes`).toBeGreaterThan(0)

      for (const step of pushSteps) {
        const where = `${name}: step "${step.name ?? step.run.split('\n')[0]}"`
        const own = lines(step)
        const setUrlAt = own.findIndex((line) => SET_URL.test(line))

        // Every push and pull is covered: by a set-url earlier in the step, or
        // by naming the authenticated URL itself.
        const vars = new Set()
        for (const [i, line] of own.entries()) {
          if (!GIT_NETWORK.test(line)) continue
          const explicit = EXPLICIT_URL.exec(line)
          if (explicit) {
            vars.add(explicit[2])
            continue
          }
          expect(
            setUrlAt,
            `${where}: \`${line.trim()}\` has no token, neither set on the remote before it in this step nor in its URL`,
          ).toBeGreaterThan(-1)
          expect(setUrlAt, `${where}: the remote is set after \`${line.trim()}\``).toBeLessThan(i)
          vars.add(SET_URL.exec(own[setUrlAt])[1])
        }

        // The token is the step's own, minted by an earlier step in this job.
        for (const variable of vars) {
          const value = step.env?.[variable]
          expect(value, `${where}: ${variable} is not in the step's own env`).toBeDefined()
          const mintedBy = MINTED.exec(String(value))?.[1]
          expect(mintedBy, `${where}: ${variable} is ${value}, not a token minted in this job`).toBeTruthy()
          const mint = steps.findIndex((s) => s.id === mintedBy)
          expect(mint, `${where}: no step with id ${mintedBy} mints ${variable}`).toBeGreaterThan(-1)
          expect(steps[mint].uses).toMatch(/^actions\/create-github-app-token@/)
          expect(mint, `${where}: ${variable} is minted after the step that reads it`).toBeLessThan(
            steps.indexOf(step),
          )
        }
      }
    },
  )

  it.each(jobs.filter((j) => j.steps.length > 0).map((j) => [j.name, j]))(
    '%s: nothing runs dependency code once the remote holds a token',
    (name, { steps }) => {
      const setAt = steps.findIndex((s) => SET_URL.test(code(s)))
      if (setAt === -1) return
      const step = steps[setAt]
      const own = lines(step)
      const setLine = own.findIndex((line) => SET_URL.test(line))
      const lastDependency = lastIndex(own, (line) => RUNS_DEPENDENCY_CODE.test(line))
      expect(
        lastDependency,
        `${name}: step "${step.name}" runs \`${own[lastDependency]?.trim()}\` after setting the token on the remote`,
      ).toBeLessThan(setLine)
      for (const later of steps.slice(setAt + 1)) {
        expect(
          RUNS_DEPENDENCY_CODE.test(code(later)),
          `${name}: step "${later.name ?? later.run}" runs dependency code after the token is set on the remote`,
        ).toBe(false)
      }
    },
  )
})
