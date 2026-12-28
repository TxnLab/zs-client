import {
  CONNECT_MODEL_ID_MAX,
  CONNECT_MODELS_MAX,
  connectRequestQuery,
} from '@txnlab/zerosignal/connect'
import { afterEach, describe, expect, it, vi } from 'vitest'

import vercelConfig from '../../vercel.json'
import type { Network } from '../algorand/network'
import {
  approvedReply,
  deniedReply,
  isFramed,
  openerPresent,
  parseConnectRequest,
  postToOpener,
  type ConnectRequest,
} from './handoff'
import { canonicalConnectOrigin } from './origin'

const NONCE = 'AAAAAAAAAAAAAAAAAAAAAA' // 22 base64url chars, 128 bits

function query(over: Record<string, string | null> = {}): string {
  const base: Record<string, string | null> = {
    v: '2',
    rail: 'algorand',
    origin: 'https://app.example.com',
    nonce: NONCE,
    name: 'Acme Notes',
    ...over,
  }
  const q = new URLSearchParams()
  for (const [k, v] of Object.entries(base)) if (v !== null) q.set(k, v)
  return `?${q}`
}

// The build's network, where a test is not about it.
const parse = (search: string, network: Network = 'mainnet') => parseConnectRequest(search, network)

describe('parseConnectRequest', () => {
  it('reads a version 2 algorand request', () => {
    expect(parse(query())).toEqual({
      ok: true,
      request: {
        origin: 'https://app.example.com',
        nonce: NONCE,
        rail: 'algorand',
        appName: 'Acme Notes',
        cap: null,
        models: [],
      },
    })
  })

  // Version 1 asked for the key of an account. Its app could not read a grant
  // token, and must hear why before the user pays for one.
  it('tells an app on version 1 that it is out of date, before anything else', () => {
    expect(parse(query({ v: '1' }))).toEqual({ ok: false, refusal: 'outdated-app' })
    expect(parse(query({ v: '1', rail: 'solana', origin: 'junk' }))).toEqual({
      ok: false,
      refusal: 'outdated-app',
    })
  })

  it('canonicalizes the origin it will derive for and post to', () => {
    const r = parse(query({ origin: 'HTTPS://App.Example.com' }))
    expect(r.ok && r.request.origin).toBe('https://app.example.com')
  })

  it('treats a missing or blank name as none, and caps a long one', () => {
    const none = parse(query({ name: null }))
    expect(none.ok && none.request.appName).toBeNull()
    const blank = parse(query({ name: '   ' }))
    expect(blank.ok && blank.request.appName).toBeNull()
    const long = parse(query({ name: 'x'.repeat(200) }))
    expect(long.ok && long.request.appName).toHaveLength(64)
  })

  it('cuts a long name by code point, never through an emoji', () => {
    // UTF-16 units 63 and 64 are the emoji's two halves: a cut by unit keeps
    // the first half alone, which is shown as U+FFFD.
    const straddling = parse(query({ name: `${'x'.repeat(63)}😀tail` }))
    expect(straddling.ok && straddling.request.appName).toBe(`${'x'.repeat(63)}😀`)
    const emoji = parse(query({ name: '😀'.repeat(70) }))
    expect(emoji.ok && emoji.request.appName).toBe('😀'.repeat(64))
  })

  it('strips control and bidi characters from the name', () => {
    const r = parse(query({ name: 'Acme\u202Emoc.live\u0007 Notes' }))
    expect(r.ok && r.request.appName).toBe('Acmemoc.live Notes')
  })

  it.each([
    [{ v: null }, 'unsupported-version'],
    [{ v: '3' }, 'unsupported-version'],
    [{ v: '02' }, 'unsupported-version'],
    [{ rail: null }, 'unsupported-rail'],
    [{ rail: 'solana' }, 'unsupported-rail'],
    [{ origin: null }, 'bad-origin'],
    [{ origin: 'http://app.example.com' }, 'bad-origin'],
    [{ origin: 'https://app.example.com/' }, 'bad-origin'],
    [{ nonce: null }, 'bad-nonce'],
    [{ nonce: 'A'.repeat(21) }, 'bad-nonce'],
    [{ nonce: 'A'.repeat(87) }, 'bad-nonce'],
    [{ nonce: `${'A'.repeat(21)}=` }, 'bad-nonce'],
  ] as const)('refuses %j as %s', (over, refusal) => {
    expect(parse(query(over))).toEqual({ ok: false, refusal })
  })

  describe('network', () => {
    const NETWORKS = ['mainnet', 'testnet', 'localnet'] as const

    it.each(NETWORKS)('takes a request that names no network, on %s', (build) => {
      expect(parse(query(), build).ok).toBe(true)
    })

    it.each(NETWORKS)('takes a request that names the build’s own network, %s', (build) => {
      expect(parse(query({ network: build }), build).ok).toBe(true)
    })

    it.each(
      NETWORKS.flatMap((build) =>
        NETWORKS.filter((asked) => asked !== build).map((asked) => [asked, build] as const),
      ),
    )('refuses a request for %s on a %s build, and says which it asked for', (asked, build) => {
      expect(parse(query({ network: asked }), build)).toEqual({
        ok: false,
        refusal: 'wrong-network',
        asked,
      })
    })

    // Exact names only, as the SDK's are: a near miss is not the build's network.
    it.each([
      '',
      'Mainnet',
      'MAINNET',
      ' mainnet',
      'mainnet ',
      'betanet',
      'main',
      '<b>mainnet</b>',
    ])('refuses the unknown network %j, and repeats none of it', (network) => {
      expect(parse(query({ network }), 'mainnet')).toEqual({
        ok: false,
        refusal: 'wrong-network',
      })
    })

    it('refuses a doubled network by its first value', () => {
      expect(parse(`${query({ network: 'testnet' })}&network=mainnet`, 'mainnet')).toEqual({
        ok: false,
        refusal: 'wrong-network',
        asked: 'testnet',
      })
    })

    it('names the version or the rail before the network', () => {
      expect(parse(query({ v: '3', network: 'testnet' }))).toEqual({
        ok: false,
        refusal: 'unsupported-version',
      })
      expect(parse(query({ rail: 'solana', network: 'testnet' }))).toEqual({
        ok: false,
        refusal: 'unsupported-rail',
      })
    })

    it('names the network before anything wrong with the rest', () => {
      expect(
        parse(query({ network: 'testnet', origin: 'http://app.example.com', nonce: 'short' })),
      ).toMatchObject({ ok: false, refusal: 'wrong-network' })
    })
  })

  // The app's side builds its query with the SDK; this is the popup reading it.
  describe('a query the SDK’s connect() builds', () => {
    it('reads back as the request it was built from', () => {
      const search = connectRequestQuery({
        rail: 'algorand',
        origin: 'https://app.example.com',
        nonce: NONCE,
        network: 'testnet',
        appName: 'Acme Notes',
        cap: 5_000_000n,
        models: ['zai/glm-5', 'qwen3-32b'],
      })
      expect(parse(`?${search}`, 'testnet')).toEqual({
        ok: true,
        request: {
          origin: 'https://app.example.com',
          nonce: NONCE,
          rail: 'algorand',
          appName: 'Acme Notes',
          cap: 5_000_000n,
          models: ['zai/glm-5', 'qwen3-32b'],
        },
      })
      expect(parse(`?${search}`, 'mainnet')).toEqual({
        ok: false,
        refusal: 'wrong-network',
        asked: 'testnet',
      })
    })

    it('carries a long emoji name through whole', () => {
      const search = connectRequestQuery({
        rail: 'algorand',
        origin: 'https://app.example.com',
        nonce: NONCE,
        appName: `${'x'.repeat(63)}😀tail`,
      })
      const r = parse(`?${search}`)
      expect(r.ok && r.request.appName).toBe(`${'x'.repeat(63)}😀`)
    })
  })

  it('reads cap as base units of USDC', () => {
    const r = parse(query({ cap: '5000000' }))
    expect(r.ok && r.request.cap).toBe(5_000_000n)
  })

  it('accepts cap from one base unit up to twelve digits', () => {
    const one = parse(query({ cap: '1' }))
    expect(one.ok && one.request.cap).toBe(1n)
    const most = parse(query({ cap: '9'.repeat(12) }))
    expect(most.ok && most.request.cap).toBe(999_999_999_999n)
  })

  // Refused, not dropped: the app asked for an amount and must hear that it
  // was not understood, not be handed some other one.
  it.each([
    ['empty', ''],
    ['zero', '0'],
    ['a leading zero', '05'],
    ['a decimal point', '5.0'],
    ['a sign', '-5'],
    ['a plus', '+5'],
    ['an exponent', '5e6'],
    ['hex', '0x10'],
    ['a unit', '5usdc'],
    ['spaces', ' 5 '],
    ['thirteen digits', '1'.repeat(13)],
  ])('refuses a cap that is %s', (_name, cap) => {
    expect(parse(query({ cap }))).toEqual({ ok: false, refusal: 'bad-cap' })
  })

  describe('the models the app needs', () => {
    const withModels = (...models: string[]) => {
      const q = new URLSearchParams(query())
      for (const model of models) q.append('model', model)
      return parse(`?${q}`)
    }

    it('takes each once, in the order they came', () => {
      const r = withModels('zai/glm-5', 'qwen3-32b', 'zai/glm-5')
      expect(r.ok && r.request.models).toEqual(['zai/glm-5', 'qwen3-32b'])
    })

    it('takes the most the SDK sends, at the longest', () => {
      const ids = Array.from({ length: CONNECT_MODELS_MAX }, (_, i) =>
        String(i).padEnd(CONNECT_MODEL_ID_MAX, 'm'),
      )
      const r = withModels(...ids)
      expect(r.ok && r.request.models).toEqual(ids)
    })

    // Shown to the user, and an app that named one must hear it was not
    // understood rather than get operators that do not serve it.
    it.each([
      ['an empty one', ['']],
      ['one too long', ['m'.repeat(CONNECT_MODEL_ID_MAX + 1)]],
      ['one with a bidi override', ['glm\u202e-5']],
      ['one with a control character', ['glm\u0007-5']],
      ['a bad one after a good one', ['glm-5', '']],
      ['too many', Array.from({ length: CONNECT_MODELS_MAX + 1 }, (_, i) => `m${i}`)],
    ])('refuses %s', (_name, models) => {
      expect(withModels(...models)).toEqual({ ok: false, refusal: 'bad-models' })
    })
  })

  // A 253-character host: four labels, at most 63 characters each.
  const HOST_253 = ['a'.repeat(63), 'b'.repeat(63), 'c'.repeat(63), 'd'.repeat(61)].join('.')

  it('accepts an origin of exactly the longest a fund note has room for', () => {
    const origin = `https://${HOST_253}:65535`
    expect(origin).toHaveLength(267)
    const r = parse(query({ origin }))
    expect(r.ok && r.request.origin).toBe(origin)
  })

  // The URL parser takes a host past DNS's limit, so the length is checked here.
  it('refuses an origin one byte longer', () => {
    const origin = `https://e${HOST_253}:65535`
    expect(origin).toHaveLength(268)
    expect(parse(query({ origin }))).toEqual({ ok: false, refusal: 'bad-origin' })
  })

  // The origin is judged before the nonce: an app with both wrong is told
  // about its origin.
  it('refuses a request with an over-long origin and a bad nonce as bad-origin', () => {
    const origin = `https://e${HOST_253}:65535`
    expect(parse(query({ origin, nonce: 'short' }))).toEqual({
      ok: false,
      refusal: 'bad-origin',
    })
    expect(parse(query({ origin: 'https://a"b.example.com', nonce: 'short' }))).toEqual({
      ok: false,
      refusal: 'bad-origin',
    })
  })

  // JSON would escape it, and the fund note seals the origin unescaped.
  it('refuses an origin with a double quote in its host', () => {
    const origin = 'https://a"b.example.com'
    // The URL parser lets it through, so the refusal is this check's.
    expect(canonicalConnectOrigin(origin)).toBe(origin)
    expect(parse(query({ origin }))).toEqual({ ok: false, refusal: 'bad-origin' })
  })

  it('accepts the nonce length bounds', () => {
    expect(parse(query({ nonce: 'A'.repeat(22) })).ok).toBe(true)
    expect(parse(query({ nonce: 'A'.repeat(86) })).ok).toBe(true)
  })
})

const REQUEST: ConnectRequest = {
  origin: 'https://app.example.com',
  nonce: NONCE,
  rail: 'algorand',
  appName: null,
  cap: null,
  models: [],
}

describe('replies', () => {
  it('approved carries the nonce and the grant token, and nothing else', () => {
    expect(approvedReply(REQUEST, 'zsg1:testnet:1:7:TOKEN')).toEqual({
      type: 'zerosignal/connect',
      v: 2,
      nonce: NONCE,
      status: 'approved',
      grantToken: 'zsg1:testnet:1:7:TOKEN',
    })
  })

  it('denied carries only the nonce', () => {
    expect(deniedReply(REQUEST)).toEqual({
      type: 'zerosignal/connect',
      v: 2,
      nonce: NONCE,
      status: 'denied',
    })
  })
})

describe('postToOpener', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    Object.defineProperty(window, 'opener', { value: null, configurable: true })
  })

  // The targetOrigin is the whole origin binding: '*' would hand the key to
  // whatever page opened the popup, whatever it claimed to be.
  it('posts only to the requested origin', () => {
    const postMessage = vi.fn()
    Object.defineProperty(window, 'opener', { value: { postMessage }, configurable: true })
    const reply = deniedReply(REQUEST)
    expect(postToOpener(REQUEST, reply)).toBe(true)
    expect(postMessage).toHaveBeenCalledExactlyOnceWith(reply, 'https://app.example.com')
  })

  it('reports a missing opener', () => {
    Object.defineProperty(window, 'opener', { value: null, configurable: true })
    expect(postToOpener(REQUEST, deniedReply(REQUEST))).toBe(false)
  })

  it('posts nothing to an opener that has closed', () => {
    const postMessage = vi.fn()
    Object.defineProperty(window, 'opener', {
      value: { postMessage, closed: true },
      configurable: true,
    })
    expect(postToOpener(REQUEST, deniedReply(REQUEST))).toBe(false)
    expect(postMessage).not.toHaveBeenCalled()
  })
})

describe('openerPresent', () => {
  afterEach(() => Object.defineProperty(window, 'opener', { value: null, configurable: true }))

  it.each([
    ['an open window', { closed: false }, true],
    ['a closed window', { closed: true }, false],
    ['no opener', null, false],
    ['an opener never set', undefined, false],
  ])('is %s → %s', (_name, value, present) => {
    Object.defineProperty(window, 'opener', { value, configurable: true })
    expect(openerPresent()).toBe(present)
  })
})

// A Cross-Origin-Opener-Policy other than unsafe-none on this site severs the
// popup from the app that opened it: window.opener reads null and the handoff
// fails with nothing in the console. Adding one for hardening must exempt
// /connect.
describe('isFramed', () => {
  it('is false in a window of its own', () => {
    expect(isFramed()).toBe(false)
    const win = {}
    expect(isFramed({ self: win, top: win })).toBe(false)
  })

  it('is true when the top window is another one', () => {
    expect(isFramed({ self: {}, top: {} })).toBe(true)
  })
})

describe('opener policy', () => {
  it('vercel.json sends no Cross-Origin-Opener-Policy', () => {
    const headers = (vercelConfig as { headers?: { headers: { key: string; value: string }[] }[] })
      .headers
    const coop = (headers ?? [])
      .flatMap((h) => h.headers)
      .filter((h) => h.key.toLowerCase() === 'cross-origin-opener-policy')
    expect(coop.every((h) => h.value.trim().toLowerCase() === 'unsafe-none')).toBe(true)
  })
})

// The page refuses to run in a frame by itself (isFramed), but that check is
// script: it runs after the embedding page already has the frame on screen.
// The header stops the browser loading the page there at all. It covers every
// path, since a framed /chat or funding screen is a clickjacking target too;
// the app's full policy is still report-only.
describe('frame policy', () => {
  type Rule = { source: string; headers: { key: string; value: string }[] }
  const rules = (vercelConfig as { headers?: Rule[] }).headers ?? []

  // Vercel anchors a source pattern at both ends and matches it strictly and
  // case-sensitively, so a trailing slash is a different path and so is
  // /Connect. The router serves the page at both.
  function sent(path: string, key: string): string[] {
    return rules
      .filter((r) => new RegExp(`^${r.source}$`).test(path))
      .flatMap((r) => r.headers)
      .filter((h) => h.key.toLowerCase() === key)
      .map((h) => h.value)
  }

  it.each(['/connect', '/connect/', '/connect/anything', '/Connect', '/CONNECT/'])(
    '%s may not be framed by any page',
    (path) => {
      expect(sent(path, 'content-security-policy')).toEqual(["frame-ancestors 'none'"])
      expect(sent(path, 'x-frame-options')).toEqual(['DENY'])
    },
  )

  // An enforced directive that is not proven against the app (script-src,
  // connect-src) breaks the popup with nothing but a console line to show
  // for it. Those stay in the report-only policy until it is enforced whole.
  it('enforces no directive but frame-ancestors, on any path', () => {
    const enforced = rules
      .flatMap((r) => r.headers)
      .filter((h) => h.key.toLowerCase() === 'content-security-policy')
      .flatMap((h) => h.value.split(';'))
      .map((d) => d.trim().split(/\s+/)[0])
    expect(enforced).toEqual(['frame-ancestors'])
  })

  it.each(['/chat', '/chat/abc', '/connectors/callback', '/'])(
    '%s may not be framed either',
    (path) => {
      expect(sent(path, 'content-security-policy')).toEqual(["frame-ancestors 'none'"])
      expect(sent(path, 'x-frame-options')).toEqual(['DENY'])
    },
  )
})
