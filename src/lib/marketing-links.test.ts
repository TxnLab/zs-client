import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  MARKETING_PATHS,
  isMarketingPath,
  leaveForMarketing,
  marketingHref,
} from './marketing-links'

describe('marketingHref', () => {
  it('keeps / relative so the visitor stays on their passkey origin', () => {
    expect(marketingHref('/')).toBe('/')
  })

  it('points the content pages at the canonical site', () => {
    expect(marketingHref('/pricing')).toBe('https://zerosignal.ai/pricing')
    expect(marketingHref('/privacy')).toBe('https://zerosignal.ai/privacy')
    expect(marketingHref('/faq')).toBe('https://zerosignal.ai/faq')
    expect(marketingHref('/terms')).toBe('https://zerosignal.ai/terms')
    expect(marketingHref('/privacy-policy')).toBe('https://zerosignal.ai/privacy-policy')
  })

  it('preserves the hash fragment', () => {
    expect(marketingHref('/pricing', 'models')).toBe('https://zerosignal.ai/pricing#models')
    expect(marketingHref('/', 'top')).toBe('/#top')
  })

  it('classifies only the owned paths as marketing', () => {
    for (const p of MARKETING_PATHS) expect(isMarketingPath(p)).toBe(true)
    for (const p of ['/chat', '/login', '/developers', '/how-it-works', '/terms/', '/pricing/'])
      expect(isMarketingPath(p)).toBe(false)
  })
})

describe('leaveForMarketing', () => {
  const original = window.location
  afterEach(() => {
    Object.defineProperty(window, 'location', { value: original, configurable: true })
  })

  // A document load, not a same-document URL change: the target is served by
  // another project, so only a real navigation reaches it.
  it('loads the marketing path as a new document', () => {
    const assign = vi.fn()
    Object.defineProperty(window, 'location', {
      value: { ...original, assign },
      configurable: true,
    })
    leaveForMarketing('/')
    leaveForMarketing('/pricing', 'models')
    expect(assign.mock.calls).toEqual([['/'], ['https://zerosignal.ai/pricing#models']])
  })
})

/**
 * A router transition to a marketing-owned path renders the SPA's view of a
 * page the marketing front project serves — invisible in tests, obvious only to
 * a signed-in user in production. The typed route tree cannot catch `/`, which
 * the app still defines, so scan for it.
 */
describe('no router navigation to a marketing-owned path', () => {
  const SRC = resolve(__dirname, '..')
  // Derived from the owned set, so a path added there is scanned for here.
  const PATHS = `(?:${[...MARKETING_PATHS]
    .sort((a, b) => b.length - a.length)
    .map((p) => p.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&'))
    .join('|')})`
  // The character after the path must end it: a quote, a hash or a query.
  const END = `['"\`#?]`
  const ROUTER_TARGETS = [
    // <Link to="/…"> / <Navigate to="/…">. `[^<]`, not `[^>]`: an earlier
    // `onClick={() => …}` attribute contains a `>`.
    new RegExp(`<(?:Link|Navigate)\\b[^<]*?\\bto=\\{?\\s*['"\`]${PATHS}${END}`),
    // redirect({ to: '/…' }) / navigate({ to: '/…' }), allowing one level of
    // nested braces (`search: { … }`) before `to`.
    new RegExp(
      `\\b(?:redirect|navigate)\\(\\s*\\{(?:[^{}]|\\{[^{}]*\\})*?\\bto:\\s*['"\`]${PATHS}${END}`,
    ),
    // router.history.push('/…') / .replace('/…')
    new RegExp(`\\bhistory\\.(?:push|replace)\\(\\s*['"\`]${PATHS}${END}`),
  ]

  function sourceFiles(dir: string): string[] {
    return readdirSync(dir).flatMap((entry) => {
      const full = join(dir, entry)
      if (statSync(full).isDirectory()) return sourceFiles(full)
      return /\.(ts|tsx)$/.test(entry) && !/\.test\.tsx?$/.test(entry) ? [full] : []
    })
  }

  it('finds none in src/', () => {
    const offenders = sourceFiles(SRC)
      .filter((path) => !path.endsWith('routeTree.gen.ts'))
      .filter((path) => {
        const source = readFileSync(path, 'utf8')
        return ROUTER_TARGETS.some((re) => re.test(source))
      })
      .map((path) => relative(SRC, path))
    expect(offenders).toEqual([])
  })

  it('would catch the shapes it guards against', () => {
    const hits = [
      `<Link to="/">`,
      `<Link\n  to="/pricing"\n  className="x">`,
      `<Link to="/" hash="models">`,
      `throw redirect({ to: '/' })`,
      `router.navigate({ to: '/faq' })`,
      `<Link onClick={() => close()} to="/">`,
      `navigate({ search: { a: 1 }, to: '/' })`,
      `router.history.push('/')`,
      `router.history.replace('/pricing?x=1')`,
      `<Link to="/privacy-policy">`,
    ]
    const misses = [
      `<Link to="/chat">`,
      `redirect({ to: '/login' })`,
      // A marketing path as a prefix is not a hit: the END check wants the
      // path to stop there.
      `<Link to="/faq-archive">`,
      `<Link to="/terms-of-use">`,
      `<Link to="/chat">Back to /</Link>`,
      `router.history.push('/chat')`,
    ]
    for (const s of hits)
      expect(
        ROUTER_TARGETS.some((re) => re.test(s)),
        s,
      ).toBe(true)
    for (const s of misses)
      expect(
        ROUTER_TARGETS.some((re) => re.test(s)),
        s,
      ).toBe(false)
  })
})
