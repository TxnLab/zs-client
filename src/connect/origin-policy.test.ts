import { afterEach, describe, expect, it, vi } from 'vitest'

import { canonicalConnectOrigin, isLocalConnectOrigin } from './origin'
import {
  connectOriginAllowed,
  connectOriginPolicy,
  parseConnectOriginPolicy,
} from './origin-policy'

const APP = 'https://app.example.com'

afterEach(() => vi.unstubAllEnvs())

describe('parseConnectOriginPolicy', () => {
  it.each([[undefined], [''], ['  '], [','], [' , ']])('refuses everything for %j', (raw) => {
    expect(parseConnectOriginPolicy(raw)).toEqual({ kind: 'none' })
  })

  it.each([['*'], [' * '], [`${APP},*`]])('allows any origin for %j', (raw) => {
    expect(parseConnectOriginPolicy(raw)).toEqual({ kind: 'any' })
  })

  // Only a bare `*` means any. A pattern is not a wider grant: it is kept as
  // the literal origin it spells, which no app can be.
  it('does not read an entry that contains * as any', () => {
    const policy = parseConnectOriginPolicy('https://*.example.com')
    expect(policy).not.toEqual({ kind: 'any' })
    expect(connectOriginAllowed('https://app.example.com', policy, 'testnet')).toBe(false)
    expect(connectOriginAllowed('https://anything.example', policy, 'testnet')).toBe(false)
  })

  it('lists canonical origins, trimmed and case-folded', () => {
    const policy = parseConnectOriginPolicy(` ${APP} , HTTPS://Other.Example.com:8443 `)
    expect(policy).toEqual({
      kind: 'list',
      origins: new Set([APP, 'https://other.example.com:8443']),
    })
  })

  // A trailing slash or a path is a typo for an origin; fixing it up would
  // allow an origin nobody wrote down.
  it('drops an entry that is not an origin, and is none when nothing is left', () => {
    expect(parseConnectOriginPolicy(`${APP}/, http://app.example.com, example.com`)).toEqual({
      kind: 'none',
    })
    expect(parseConnectOriginPolicy(`${APP}/,${APP}`)).toEqual({
      kind: 'list',
      origins: new Set([APP]),
    })
  })
})

describe('connectOriginPolicy', () => {
  it('reads VITE_ZS_CONNECT_ORIGINS, and refuses everything when it is unset', () => {
    expect(connectOriginPolicy()).toEqual({ kind: 'none' })
    vi.stubEnv('VITE_ZS_CONNECT_ORIGINS', APP)
    expect(connectOriginPolicy()).toEqual({ kind: 'list', origins: new Set([APP]) })
  })
})

describe('connectOriginAllowed', () => {
  const list = parseConnectOriginPolicy(APP)
  const any = parseConnectOriginPolicy('*')
  const none = parseConnectOriginPolicy(undefined)

  it('refuses every origin with no policy', () => {
    expect(connectOriginAllowed(APP, none, 'mainnet')).toBe(false)
    expect(connectOriginAllowed('http://localhost:5173', none, 'testnet')).toBe(false)
  })

  it('allows a listed origin and only that exact origin', () => {
    expect(connectOriginAllowed(APP, list, 'mainnet')).toBe(true)
    for (const other of [
      'https://app.example.com:8443',
      'https://sub.app.example.com',
      'https://example.com',
      'https://app.example.com.evil.test',
    ]) {
      expect(connectOriginAllowed(other, list, 'mainnet')).toBe(false)
    }
  })

  it('allows any site under *', () => {
    expect(connectOriginAllowed('https://anything.example', any, 'mainnet')).toBe(true)
  })

  const LOCAL = [
    'http://localhost:5173',
    'http://127.0.0.1:5173',
    'http://[::1]:5173',
    'https://localhost',
    'https://localhost.:8443',
    'https://app.localhost:3000',
    'https://app.localhost.',
    'https://127.0.0.2',
    'https://0.0.0.0',
    'https://[::]',
    'https://[::ffff:7f00:1]',
    'https://192.168.1.20:3000',
  ]

  // Each is an origin the request parser accepts, so the policy is the only
  // thing between it and a key.
  it.each(LOCAL)('%s is a canonical origin', (origin) => {
    expect(canonicalConnectOrigin(origin)).toBe(origin)
  })

  it.each(LOCAL)('refuses local %s on mainnet, listed or under *', (origin) => {
    expect(connectOriginAllowed(origin, any, 'mainnet')).toBe(false)
    expect(connectOriginAllowed(origin, parseConnectOriginPolicy(origin), 'mainnet')).toBe(false)
  })

  it.each(LOCAL)('allows local %s off mainnet when the policy does', (origin) => {
    expect(connectOriginAllowed(origin, any, 'testnet')).toBe(true)
    expect(connectOriginAllowed(origin, any, 'localnet')).toBe(true)
    expect(connectOriginAllowed(origin, list, 'testnet')).toBe(false)
  })
})

describe('isLocalConnectOrigin', () => {
  // Names that only look local: a site that owns one is a site.
  it.each([
    'https://localhost.example.com',
    'https://notlocalhost',
    'https://127.example.com',
    'https://1127.0.0.1.example.com',
    'https://1.2.3.4.example.com',
    'https://example.com.',
  ])('is false for %s', (origin) => {
    expect(isLocalConnectOrigin(origin)).toBe(false)
  })
})
