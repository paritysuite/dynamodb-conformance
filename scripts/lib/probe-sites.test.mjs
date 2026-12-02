import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DIRECT_PROBE_ALLOW_LIST, probeSiteViolations, scanProbeSites, stripComments } from './probe-sites.mjs'

// Every capability probe either goes through src/probe.ts or is named in the
// allow-list with the reason it keeps a single attempt. A direct probe that is
// neither would read a target crashing on a feature as one unanswered test per
// case rather than a skip, and nothing else would notice.

const ROOT = new URL('../..', import.meta.url).pathname

describe('probe sites in the suite', () => {
  const sites = scanProbeSites(ROOT)

  it('scans the suite, and finds probes on both sides of the line', () => {
    // A scan that read nothing would pass the guard below for the wrong reason.
    expect(sites.length).toBeGreaterThan(150)
    expect(sites.filter((s) => s.routed > 0).length).toBeGreaterThan(20)
    expect(sites.filter((s) => s.direct > 0).length).toBe(Object.keys(DIRECT_PROBE_ALLOW_LIST).length)
  })

  it('has no direct probe outside the wrapper and the allow-list', () => {
    expect(probeSiteViolations(sites)).toEqual([])
  })

  it('gives every allow-list entry a reason', () => {
    for (const [path, entry] of Object.entries(DIRECT_PROBE_ALLOW_LIST)) {
      expect(entry.reason.length, path).toBeGreaterThan(20)
      expect(entry.calls, path).toBeGreaterThan(0)
    }
  })
})

describe('the guard on a fixture tree', () => {
  let root
  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true })
    root = undefined
  })

  function tree(files) {
    root = mkdtempSync(join(tmpdir(), 'probe-sites-'))
    for (const [path, body] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true })
      writeFileSync(join(root, path), body)
    }
    return scanProbeSites(root)
  }

  const directProbe = [
    'beforeAll(async () => {',
    '  try { await send() } catch (e) {',
    '    if (isUnsupportedFault(e)) supported = false',
    '  }',
    '})',
  ].join('\n')

  it('fails on a direct isUnsupportedFault probe that is not allow-listed', () => {
    const sites = tree({ 'tests/feature.test.ts': directProbe, 'src/helpers.ts': '' })
    const problems = probeSiteViolations(sites, {})
    expect(problems).toHaveLength(1)
    expect(problems[0]).toMatch(/^tests\/feature\.test\.ts: 1 direct probe call/)
  })

  it('fails on a direct supportsControlPlaneOp probe that is not allow-listed', () => {
    const sites = tree({
      'tests/feature.test.ts': 'beforeAll(async () => { ok = await supportsControlPlaneOp(() => send()) })',
      'src/helpers.ts': '',
    })
    expect(probeSiteViolations(sites, {})).toHaveLength(1)
  })

  it('passes the same probe once allow-listed, and flags a stale entry', () => {
    const sites = tree({ 'tests/feature.test.ts': directProbe, 'src/helpers.ts': '' })
    expect(probeSiteViolations(sites, { 'tests/feature.test.ts': { calls: 1, reason: 'composite' } })).toEqual([])
    expect(probeSiteViolations(sites, { 'tests/feature.test.ts': { calls: 2, reason: 'composite' } })).toEqual([
      'tests/feature.test.ts: allow-list says 2 direct probe call(s), the file holds 1. Shrink the entry.',
    ])
  })

  it('passes a probe routed through the wrapper, and a comment naming the predicate', () => {
    const sites = tree({
      'tests/feature.test.ts': [
        '// isUnsupportedFault(e) is the rule the wrapper applies first.',
        '/* supportsControlPlaneOp(fn) would keep a single attempt */',
        'beforeAll(async () => { probe = await probeSupport(() => send(), { declines: declinesPartiql }) })',
        'beforeEach((ctx) => skipIfDeclined(ctx, probe))',
      ].join('\n'),
      'src/helpers.ts': '',
    })
    expect(probeSiteViolations(sites, {})).toEqual([])
    expect(sites.find((s) => s.path === 'tests/feature.test.ts')).toEqual({ path: 'tests/feature.test.ts', direct: 0, routed: 2 })
  })

  it('leaves out the wrapper, the predicate definition and the unit tests under src', () => {
    const sites = tree({
      'src/probe.ts': 'if (isUnsupportedFault(e)) return',
      'src/unsupported.ts': 'export function isUnsupportedFault(err) { return false }',
      'src/probe.test.ts': 'expect(isUnsupportedFault(e)).toBe(true)',
      'tests/feature.test.ts': '',
    })
    expect(sites.map((s) => s.path)).toEqual(['tests/feature.test.ts'])
    expect(probeSiteViolations(sites, {})).toEqual([])
  })

  it('does not count a function declaration as a call', () => {
    const sites = tree({ 'src/infra.ts': 'export async function supportsControlPlaneOp(fn) { return true }', 'tests/a.test.ts': '' })
    expect(sites.find((s) => s.path === 'src/infra.ts').direct).toBe(0)
  })
})

describe('stripComments', () => {
  it('blanks line and block comments and keeps a URL in code', () => {
    const out = stripComments("a(1) // isUnsupportedFault(e)\n/* x(\n y( */ b('http://x')")
    expect(out).not.toMatch(/isUnsupportedFault|x\(|y\(/)
    expect(out).toMatch(/a\(1\)/)
    expect(out).toMatch(/b\('http:\/\/x'\)/)
    expect(out.split('\n')).toHaveLength(3)
  })
})
