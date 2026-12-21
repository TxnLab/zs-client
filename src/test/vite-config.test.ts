// @vitest-environment node
import type { ConfigEnv, UserConfig } from 'vite'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import viteConfig from '../../vite.config.ts'

const MAINNET_APP = '3628061142'
const TESTNET_APP = '765860477'

// Blank rather than undefined: the config's loadEnv lets a set process.env
// value win over the env files, so a developer's own settings stay out.
beforeEach(() => {
  for (const name of [
    'VITE_ALGOD_NETWORK',
    'VITE_ZS_ESCROW_APP_ID',
    'VITE_FUNDER_MNEMONIC',
    'VITE_ZS_DEV_TEE_UNPUBLISHED',
    'VITE_ZS_ALLOW_LOCALHOST',
    'VITE_ZS_PRIVACY',
    'VITE_ZS_STATIC_BUILD',
    // The config writes these; stubbed so each test's writes are undone.
    'VITE_ZS_COMPAT_FINGERPRINT',
    'VITE_ZS_VERCEL_ENV',
  ]) {
    vi.stubEnv(name, '')
  }
  vi.stubEnv('VITE_ZS_COMMIT_SHA', 'test-sha')
})

function load(command: ConfigEnv['command'], env: Record<string, string> = {}) {
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value)
  const { define } = (viteConfig as (env: ConfigEnv) => UserConfig)({
    command,
    mode: command === 'build' ? 'production' : 'development',
    isPreview: false,
  })
  return {
    network: define?.['import.meta.env.VITE_ALGOD_NETWORK'],
    appId: define?.['import.meta.env.VITE_ZS_ESCROW_APP_ID'],
    fingerprint: process.env.VITE_ZS_COMPAT_FINGERPRINT,
  }
}

describe('the network and escrow app a build targets', () => {
  it.each(['build', 'serve'] as const)(
    'is mainnet and its app with nothing set (%s)',
    (command) => {
      expect(load(command)).toMatchObject({ network: '"mainnet"', appId: `"${MAINNET_APP}"` })
    },
  )

  it('takes the app of the network that is set', () => {
    expect(load('build', { VITE_ALGOD_NETWORK: 'testnet' })).toMatchObject({
      network: '"testnet"',
      appId: `"${TESTNET_APP}"`,
    })
  })

  it('keeps an app id that is no network’s preset', () => {
    expect(load('build', { VITE_ZS_ESCROW_APP_ID: '42' }).appId).toBe('"42"')
  })

  // The IPFS copy is checked by rebuilding it with nothing set, and the
  // fingerprint is in the bundle.
  it('is the same spelled out as left unset, fingerprint included', () => {
    const unset = load('build')
    expect(unset.fingerprint).toMatch(/^[0-9a-f]{12}$/)
    expect(
      load('build', { VITE_ALGOD_NETWORK: 'MainNet', VITE_ZS_ESCROW_APP_ID: MAINNET_APP }),
    ).toEqual(unset)
  })

  it.each([
    ['mainnet', TESTNET_APP],
    ['testnet', MAINNET_APP],
  ])('refuses %s with the other network’s app', (network, appId) => {
    expect(() =>
      load('build', { VITE_ALGOD_NETWORK: network, VITE_ZS_ESCROW_APP_ID: appId }),
    ).toThrow(/escrow app, but the network is/)
  })

  it('refuses a localnet build with no app id, but lets the dev server start', () => {
    expect(() => load('build', { VITE_ALGOD_NETWORK: 'localnet' })).toThrow(
      /must be set for a localnet build/,
    )
    expect(load('serve', { VITE_ALGOD_NETWORK: 'localnet' })).toMatchObject({
      network: '"localnet"',
      appId: undefined,
    })
  })
})

describe('what a mainnet or static build refuses to bake in', () => {
  const FORBIDDEN = [
    ['VITE_FUNDER_MNEMONIC', 'word word'],
    ['VITE_ZS_DEV_TEE_UNPUBLISHED', '1'],
    ['VITE_ZS_ALLOW_LOCALHOST', '1'],
    ['VITE_ZS_PRIVACY', '0'],
  ] as const

  it.each(FORBIDDEN)('%s, with the network unset', (name, value) => {
    expect(() => load('build', { [name]: value })).toThrow(name)
  })

  it.each(FORBIDDEN)('%s, in a static testnet build', (name, value) => {
    expect(() =>
      load('build', { VITE_ALGOD_NETWORK: 'testnet', VITE_ZS_STATIC_BUILD: '1', [name]: value }),
    ).toThrow(name)
  })

  it.each(FORBIDDEN)('but %s is allowed on testnet', (name, value) => {
    expect(load('build', { VITE_ALGOD_NETWORK: 'testnet', [name]: value }).network).toBe(
      '"testnet"',
    )
  })
})
