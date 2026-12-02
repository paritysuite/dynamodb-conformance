import { readdirSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { load as loadYaml } from 'js-yaml'

// The job is the unit that can push to main. A job that installs or runs
// dependency code (`npm ci`, the tests, `node scripts/...`) never holds the
// results bot's key or a GITHUB_TOKEN that can write contents, and the jobs
// that do hold one run nothing but git, gh, jq and the shell around them. A
// job that has to publish a commit is split in two: the build job commits
// locally and hands the commit over as a git bundle, and the push job applies
// and pushes it.
//
// On top of that, no checkout leaves its token in .git/config, and no token is
// spliced into a script or handed to every step through job- or workflow-level
// env.
//
// What this cannot see: commands run inside reusable workflows or composite
// actions. The jobs held to the allowlist below use neither.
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

// The jobs given the results bot's key. A new one has to be added here on
// purpose, so the rules below are known to have been applied to it.
const KEY_JOBS = [
  'conformance.yml / capture-push',
  'release.yml / measure',
  'release.yml / release',
  'results-table.yml / publish',
  'sweep.yml / push-health',
]

// The jobs whose GITHUB_TOKEN can write contents: reading drafts and
// publishing one both need push access.
const CONTENTS_WRITE_JOBS = [
  'publish-release.yml / drafts',
  'publish-release.yml / publish',
  'release.yml / drafts',
]

// The jobs that push to main.
const PUSHING_JOBS = [
  'conformance.yml / capture-push',
  'release.yml / release',
  'results-table.yml / publish',
  'sweep.yml / push-health',
]

// The only actions a key-holding or contents-writing job may use.
const ALLOWED_ACTIONS = [
  'actions/checkout@',
  'actions/download-artifact@',
  'actions/create-github-app-token@',
]

// Every command such a job's scripts may run, in any position: first on a
// line, after `&&`, `||`, `;` or `|`, or inside `$(...)`. Nothing here
// resolves to the repository's code or its dependencies.
const ALLOWED_COMMANDS = new Set([
  'git',
  'gh',
  'jq',
  'echo',
  'test',
  '[',
  'if',
  'then',
  'else',
  'elif',
  'fi',
  'for',
  'do',
  'done',
  'break',
  'sleep',
  'seq',
  'date',
  'exit',
  'read',
  'cd',
  'set',
  'true',
])
const BEFORE_A_COMMAND = new Set(['if', 'then', 'else', 'elif', 'do', '!', 'while', 'until'])

// Anything that runs installed or repository code, wherever it appears.
const DEPENDENCY_CODE =
  /\b(node|npm|npx|yarn|pnpm|vitest|corepack|bun|deno)\b|bash\s+scripts\/|node_modules/

const GIT_NETWORK = /\bgit\s+(push|pull)\b/
const SET_URL = /git remote set-url origin\s+"?https:\/\/x-access-token:\$\{?(\w+)\}?@/
const EXPLICIT_URL = /\bgit\s+(push|pull)\b.*https:\/\/x-access-token:\$\{?(\w+)\}?@/
const MINTED = /^\$\{\{\s*steps\.([\w-]+)\.outputs\.token\s*\}\}$/
const CREDENTIAL = /secrets\.|\btoken\b/i
// A credential spliced into a script by expression rather than read from the
// step's env. Other secrets inlined in scripts (a bucket name, a distribution
// id) are not credentials and are left alone.
const INLINE_CREDENTIAL =
  /\$\{\{[^}]*(github\.token|outputs\.token|secrets\.\w*(token|key|pat|password|credential)\w*)[^}]*\}\}/i
const HOLDS_KEY = /RESULTS_BOT_PRIVATE_KEY|actions\/create-github-app-token@/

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

// Quoted text dropped, so a separator or a word inside a string is read as
// data rather than as a command.
const dropQuoted = (text) => {
  let out = ''
  let quote = null
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quote === null) {
      if (c === "'" || c === '"') quote = c
      out += c
    } else if (c === quote) {
      quote = null
      out += c
    } else if (quote === '"' && c === '\\') {
      i++
    }
  }
  return out
}

// Shell forms the reading below does not follow. A script in a restricted job
// that uses one is refused rather than read wrongly.
const UNREAD_FORMS = [
  [/[<>]\(/, 'a process substitution'],
  [/(^|[^&>])&(?![&>])/m, 'a background job'],
]

// Whether a script has a backtick that runs a command: one outside single
// quotes and not escaped.
const hasBacktick = (script) => {
  let quote = null
  for (let i = 0; i < script.length; i++) {
    const c = script[i]
    if (quote !== "'" && c === '\\') {
      i++
    } else if (quote === null && (c === "'" || c === '"')) {
      quote = c
    } else if (quote !== null && c === quote) {
      quote = null
    } else if (quote !== "'" && c === '`') {
      return true
    }
  }
  return false
}

// Every command a script runs, by its first word, with leading assignments and
// keywords stripped. Command substitutions are lifted out, innermost first,
// and read as scripts of their own. A form it cannot follow comes back as an
// entry starting with `unreadable:`, which no allowlist admits.
const commandsOf = (script) => {
  if (hasBacktick(script)) return ['unreadable: a backtick substitution']

  const pieces = []
  let text = script
  let previous
  do {
    previous = text
    text = text.replace(/\$\(([^()]*)\)/g, (_, inner) => {
      pieces.push(inner)
      return 'SUBSTITUTED'
    })
  } while (text !== previous)
  pieces.push(text)

  const commands = []
  for (const piece of pieces) {
    // A substitution still here has parentheses inside it, which the lifting
    // above does not follow.
    if (piece.includes('$(')) commands.push('unreadable: a nested command substitution')
    const unquoted = dropQuoted(piece)
    for (const [form, what] of UNREAD_FORMS) {
      if (form.test(unquoted)) commands.push(`unreadable: ${what}`)
    }
    for (const segment of unquoted.split(/\n|;|&&|\|\||\|/)) {
      const words = segment.trim().split(/\s+/).filter(Boolean)
      while (words.length > 0 && (BEFORE_A_COMMAND.has(words[0]) || /^\w+=/.test(words[0]))) {
        words.shift()
      }
      if (words.length > 0) commands.push(words[0])
    }
  }
  return commands
}

const holdsMintedToken = (step) =>
  Object.values(step.env ?? {}).some((value) => /steps\.[\w-]+\.outputs\.token/.test(String(value)))

const isCheckout = (step) => typeof step.uses === 'string' && step.uses.startsWith('actions/checkout@')

// A job's GITHUB_TOKEN can write contents when its own permissions say so,
// when it sets none and the workflow's say so, or when neither sets any, which
// leaves the repository default and is treated here as write.
const writesContents = (doc, job) => {
  const permissions = job.permissions ?? doc.permissions
  if (permissions === undefined || permissions === 'write-all') return true
  if (typeof permissions === 'string') return false
  return permissions.contents === 'write'
}

const jobs = workflows.flatMap(({ file, doc }) =>
  Object.entries(doc.jobs ?? {}).map(([id, job]) => ({
    name: `${file} / ${id}`,
    file,
    job,
    steps: job.steps ?? [],
    // Over the whole job, so a key referenced from a `with:`, an `env:` or a
    // script all count.
    holdsKey: HOLDS_KEY.test(JSON.stringify(job)),
    writesContents: writesContents(doc, job),
  })),
)

// What a job holding the key or a contents-writing token does beyond git, gh,
// jq and the shell, one line per offence.
const offencesOf = (steps) => {
  const offences = []
  for (const [index, step] of steps.entries()) {
    const where = `step ${index + 1} (${step.name ?? step.uses ?? 'run'})`
    if (step.uses !== undefined && !ALLOWED_ACTIONS.some((prefix) => step.uses.startsWith(prefix))) {
      offences.push(`${where} uses ${step.uses}`)
    }
    if (step.run === undefined) continue
    const script = code(step)
    const dependency = DEPENDENCY_CODE.exec(script)
    if (dependency) offences.push(`${where} runs \`${dependency[0]}\``)
    for (const command of commandsOf(script)) {
      if (!ALLOWED_COMMANDS.has(command)) offences.push(`${where} runs \`${command}\``)
    }
  }
  return offences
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

  it('checks every checkout, key, write token and push in the workflows', () => {
    const checkouts = jobs.flatMap((j) => j.steps).filter(isCheckout).length
    const pushing = jobs
      .filter((j) => j.steps.some((s) => GIT_NETWORK.test(code(s))))
      .map((j) => j.name)
      .sort()
    const holding = jobs.flatMap((j) => j.steps).filter(holdsMintedToken).length
    // 42 checkouts across the seven workflows, four jobs that push, and seven
    // steps handed a minted token.
    expect(checkouts).toBe(42)
    expect(pushing).toEqual(PUSHING_JOBS)
    expect(holding).toBe(7)
    expect(jobs.filter((j) => j.holdsKey).map((j) => j.name).sort()).toEqual(KEY_JOBS)
    expect(jobs.filter((j) => j.writesContents).map((j) => j.name).sort()).toEqual(CONTENTS_WRITE_JOBS)
  })

  it('refuses the shell forms it cannot read', () => {
    for (const script of [
      'echo "$(python3 -c \'print(1)\')"',
      'echo "`id`"',
      'diff <(git log) b',
      'git fetch x & wait',
    ]) {
      expect(commandsOf(script).some((c) => c.startsWith('unreadable:')), script).toBe(true)
    }
    // Escaped backticks and redirections are read as they are.
    expect(commandsOf('echo "a \\`b\\` c" 2>&1 >&2')).toEqual(['echo'])
  })

  it('reads every command position in a script', () => {
    const script = [
      'set -euo pipefail',
      "before=$(gh run list --jq '.[0] // 0')",
      'if ! git merge-base --is-ancestor "$A" b; then echo "x; y && z"; exit 1; fi',
      'for i in $(seq 1 3); do git rebase --abort 2>/dev/null || true; done',
      'gh api x | jq -s . && sleep 5',
    ].join('\n')
    expect(commandsOf(script)).toEqual([
      'gh',
      'seq',
      'set',
      'git',
      'echo',
      'exit',
      'fi',
      'for',
      'git',
      'true',
      'done',
      'gh',
      'jq',
      'sleep',
    ])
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

describe('no credential is spliced into a script', () => {
  it.each(jobs.filter((j) => j.steps.some((s) => s.run !== undefined)).map((j) => [j.name, j]))(
    '%s',
    (name, { steps }) => {
      const spliced = steps
        .filter((step) => INLINE_CREDENTIAL.test(code(step)))
        .map((step) => step.name ?? step.run.split('\n')[0])
      expect(spliced, `${name}: read the token from the step's env instead`).toEqual([])
    },
  )
})

describe('a job holding the key or a contents-writing token runs nothing else', () => {
  it.each(jobs.filter((j) => j.holdsKey || j.writesContents).map((j) => [j.name, j]))(
    '%s',
    (name, { steps }) => {
      expect(offencesOf(steps), `${name} may run only git, gh, jq and the shell`).toEqual([])
    },
  )
})

describe('a step that pushes brings its own token, minted in its job', () => {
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
})
