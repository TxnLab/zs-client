import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { setActiveCredentialId } from '../auth/active-credential'
import { act, renderHook } from '@testing-library/react'

import {
  adoptRailInvite,
  captureRailInvite,
  getRail,
  hasChosenRail,
  isRailStorageEvent,
  paysOnAlgorand,
  RAIL_CHANGE_EVENT,
  setRail,
  solanaNetwork,
  solanaRailAvailable,
  useRail,
} from './rail'

beforeEach(() => {
  localStorage.clear()
  setActiveCredentialId(null)
  vi.stubEnv('VITE_ZS_SOLANA', '1')
  vi.stubEnv('VITE_ALGOD_NETWORK', 'testnet')
})

afterEach(() => {
  vi.unstubAllEnvs()
  setActiveCredentialId(null)
})

// Node (2, 1) on Solana and node (2, 1) on Algorand are different machines.
describe('per-rail routing stores', () => {
  it('keep one rail’s exclusion off the other', async () => {
    const { __resetExcludedNodesForTests, isNodeExcluded, markNodeExcluded } =
      await import('../operators/excluded-nodes')
    __resetExcludedNodesForTests()
    try {
      markNodeExcluded(2, 1)
      expect(isNodeExcluded(2, 1)).toBe(true)
      setRail('solana', null)
      expect(isNodeExcluded(2, 1)).toBe(false)
      setRail('algorand', null)
      expect(isNodeExcluded(2, 1)).toBe(true)
    } finally {
      __resetExcludedNodesForTests()
    }
  })

  it('reset every rail’s store, not only the current one', async () => {
    const { __resetExcludedNodesForTests, isNodeExcluded, markNodeExcluded } =
      await import('../operators/excluded-nodes')
    setRail('solana', null)
    markNodeExcluded(2, 1)
    setRail('algorand', null)
    __resetExcludedNodesForTests()
    setRail('solana', null)
    expect(isNodeExcluded(2, 1)).toBe(false)
  })
})

describe('isRailStorageEvent', () => {
  // Another tab's localStorage.clear() arrives with no key, and wipes the rail.
  it('counts a clear as a rail change', () => {
    expect(isRailStorageEvent(new StorageEvent('storage', { key: null }))).toBe(true)
    expect(isRailStorageEvent(new StorageEvent('storage', { key: 'hayai:lastRail' }))).toBe(true)
    expect(isRailStorageEvent(new StorageEvent('storage', { key: 'hayai:rail:cred-a' }))).toBe(true)
    expect(isRailStorageEvent(new StorageEvent('storage', { key: 'hayai:other' }))).toBe(false)
  })
})

describe('useRail', () => {
  it('is Algorand for an unlocked passkey that hasn’t opted in', () => {
    setActiveCredentialId('cred-a')
    expect(renderHook(() => useRail()).result.current).toBe('algorand')
  })

  it('follows a switch', () => {
    setActiveCredentialId('cred-a')
    const { result } = renderHook(() => useRail())
    act(() => setRail('solana', 'cred-a'))
    expect(result.current).toBe('solana')
    act(() => setRail('algorand', 'cred-a'))
    expect(result.current).toBe('algorand')
  })

  it('is Algorand in a build without the Solana rail', () => {
    setRail('solana', 'cred-a')
    vi.stubEnv('VITE_ZS_SOLANA', '')
    setActiveCredentialId('cred-a')
    expect(renderHook(() => useRail()).result.current).toBe('algorand')
  })
})

describe('the rail', () => {
  it('is Algorand until a passkey chooses, and per passkey after', () => {
    expect(getRail('cred-a')).toBe('algorand')
    expect(hasChosenRail('cred-a')).toBe(false)
    setRail('solana', 'cred-a')
    expect(getRail('cred-a')).toBe('solana')
    expect(hasChosenRail('cred-a')).toBe(true)
    expect(getRail('cred-b')).toBe('algorand')
  })

  it('reads the active passkey’s choice when none is named', () => {
    setRail('solana', 'cred-a')
    setActiveCredentialId('cred-a')
    expect(getRail()).toBe('solana')
    setActiveCredentialId('cred-b')
    expect(getRail()).toBe('algorand')
  })

  // A second person's choice on a shared device must not move an account
  // that never chose to another chain.
  it('reads the device’s last choice before unlock, and never as a passkey’s', () => {
    setRail('solana', 'cred-a')
    expect(getRail(null)).toBe('solana')
    expect(getRail('cred-b')).toBe('algorand')
    expect(hasChosenRail('cred-b')).toBe(false)
  })

  it('is Algorand in a build without the flag, whatever was stored', () => {
    setRail('solana', 'cred-a')
    vi.stubEnv('VITE_ZS_SOLANA', '')
    expect(solanaRailAvailable()).toBe(false)
    expect(getRail('cred-a')).toBe('algorand')
    expect(getRail(null)).toBe('algorand')
  })

  // Solana devnet is an opt-in beside Algorand mainnet.
  it('is available on mainnet, paying on devnet', () => {
    vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet')
    expect(solanaRailAvailable()).toBe(true)
    expect(solanaNetwork()).toEqual({ rail: 'solana', network: 'devnet' })
    setRail('solana', 'cred-a')
    expect(getRail('cred-a')).toBe('solana')
  })

  it('reads an unknown stored value as Algorand', () => {
    localStorage.setItem('hayai:rail:cred-a', 'ethereum')
    expect(getRail('cred-a')).toBe('algorand')
    expect(hasChosenRail('cred-a')).toBe(false)
  })

  it('announces a change', () => {
    const seen = vi.fn()
    window.addEventListener('zs:rail-changed', seen)
    setRail('solana', 'cred-a')
    window.removeEventListener('zs:rail-changed', seen)
    expect(seen).toHaveBeenCalledOnce()
  })
})

// A passkey's Algorand account is provisioned unless it opted into Solana.
describe('paysOnAlgorand', () => {
  it('holds for every passkey until it opts into Solana', () => {
    expect(paysOnAlgorand('cred-a')).toBe(true)
    setRail('solana', 'cred-a')
    expect(paysOnAlgorand('cred-a')).toBe(false)
    setRail('algorand', 'cred-a')
    expect(paysOnAlgorand('cred-a')).toBe(true)
  })

  // A key with no passkey matched can't have opted in, and the device's last
  // choice is never a passkey's.
  it('holds for a key with no passkey, whatever the device chose last', () => {
    setRail('solana', null)
    expect(paysOnAlgorand(null)).toBe(true)
    expect(paysOnAlgorand('cred-a')).toBe(true)
  })

  it('always holds in a build without the Solana rail', () => {
    setRail('solana', 'cred-a')
    vi.stubEnv('VITE_ZS_SOLANA', '')
    expect(paysOnAlgorand('cred-a')).toBe(true)
    expect(paysOnAlgorand(null)).toBe(true)
  })
})

describe('the invite onto Solana', () => {
  const T = 1_800_000_000_000

  it('turns the pre-login catalog to Solana and moves the passkey the next sign-up makes', () => {
    captureRailInvite('?try=solana-devnet', T)
    expect(getRail(null, T)).toBe('solana')
    expect(hasChosenRail('cred-a')).toBe(false)
    adoptRailInvite('cred-a', true, T + 1000)
    expect(getRail('cred-a')).toBe('solana')
    expect(paysOnAlgorand('cred-a')).toBe(false)
  })

  // On mainnet no existing passkey has chosen, so "hasn't chosen" alone would
  // move an account with real USDC, for whoever unlocks next on the device.
  it('never moves a passkey that isn’t signing up, and is spent on it', () => {
    captureRailInvite('?try=solana-devnet', T)
    adoptRailInvite('cred-a', false, T + 1000)
    expect(getRail('cred-a')).toBe('algorand')
    expect(hasChosenRail('cred-a')).toBe(false)
    expect(getRail(null, T + 1000)).toBe('algorand')
    adoptRailInvite('cred-b', true, T + 2000)
    expect(getRail('cred-b')).toBe('algorand')
  })

  it('is taken once', () => {
    captureRailInvite('?try=solana-devnet', T)
    adoptRailInvite('cred-a', true, T + 1000)
    adoptRailInvite('cred-b', true, T + 2000)
    expect(getRail('cred-b')).toBe('algorand')
  })

  it('never overrides a passkey’s own choice, and is spent on it', () => {
    setRail('algorand', 'cred-a')
    captureRailInvite('?try=solana-devnet', T)
    adoptRailInvite('cred-a', true, T + 1000)
    expect(getRail('cred-a')).toBe('algorand')
    adoptRailInvite('cred-b', true, T + 2000)
    expect(getRail('cred-b')).toBe('algorand')
  })

  it('waits for a passkey: a key with none neither takes nor spends it', () => {
    captureRailInvite('?try=solana-devnet', T)
    adoptRailInvite(null, true, T + 1000)
    adoptRailInvite('cred-a', true, T + 2000)
    expect(getRail('cred-a')).toBe('solana')
  })

  // One left on a shared device must not move whoever signs up next week, nor
  // keep the device's pre-login catalog on Solana.
  it('expires after an hour', () => {
    captureRailInvite('?try=solana-devnet', T)
    expect(getRail(null, T + 60 * 60 * 1000 + 1)).toBe('algorand')
    adoptRailInvite('cred-a', true, T + 60 * 60 * 1000 + 1)
    expect(getRail('cred-a')).toBe('algorand')
  })

  // A timestamp ahead of the clock (skew, or a hand-edited value) would
  // otherwise keep the invite live past its hour.
  it('is not live before the moment it was taken', () => {
    captureRailInvite('?try=solana-devnet', T)
    expect(getRail(null, T - 1)).toBe('algorand')
    adoptRailInvite('cred-a', true, T - 1)
    expect(getRail('cred-a')).toBe('algorand')
  })

  it('steers the pre-login catalog over a device whose last choice was Algorand', () => {
    setRail('algorand', null)
    captureRailInvite('?try=solana-devnet', T)
    expect(getRail(null, T + 1000)).toBe('solana')
  })

  it('is taken right at the hour', () => {
    captureRailInvite('?try=solana-devnet', T)
    expect(getRail(null, T + 60 * 60 * 1000)).toBe('solana')
    adoptRailInvite('cred-a', true, T + 60 * 60 * 1000)
    expect(getRail('cred-a')).toBe('solana')
  })

  it('ignores another value, another parameter, or no query', () => {
    captureRailInvite('?try=solana', T)
    captureRailInvite('?rail=solana-devnet', T)
    captureRailInvite('', T)
    expect(getRail(null, T)).toBe('algorand')
    adoptRailInvite('cred-a', true, T + 1000)
    expect(getRail('cred-a')).toBe('algorand')
  })

  it('does nothing in a build without the Solana rail', () => {
    vi.stubEnv('VITE_ZS_SOLANA', '')
    captureRailInvite('?try=solana-devnet', T)
    vi.stubEnv('VITE_ZS_SOLANA', '1')
    adoptRailInvite('cred-a', true, T + 1000)
    expect(getRail('cred-a')).toBe('algorand')
  })

  // The paying Client restarts on the event, so a signed-in user reloading an
  // invite URL must not have theirs closed mid-turn.
  it('fires the change event only when this tab’s rail moves', () => {
    const seen = vi.fn()
    window.addEventListener(RAIL_CHANGE_EVENT, seen)
    try {
      captureRailInvite('?try=solana-devnet', T)
      expect(seen).toHaveBeenCalledTimes(1)
      captureRailInvite('?try=solana-devnet', T + 1000)
      expect(seen).toHaveBeenCalledTimes(1)
    } finally {
      window.removeEventListener(RAIL_CHANGE_EVENT, seen)
    }
  })

  it('tells other tabs through its storage key', () => {
    expect(isRailStorageEvent(new StorageEvent('storage', { key: 'hayai:railInvite' }))).toBe(true)
  })
})

describe('solanaNetwork', () => {
  it('pairs testnet and mainnet with devnet, and localnet with localnet', () => {
    expect(solanaNetwork()).toEqual({ rail: 'solana', network: 'devnet' })
    vi.stubEnv('VITE_ALGOD_NETWORK', 'localnet')
    expect(solanaNetwork()).toEqual({ rail: 'solana', network: 'localnet' })
  })

  it('takes the RPC override without its trailing slash', () => {
    vi.stubEnv('VITE_ZS_SOLANA_RPC', 'https://rpc.example/key/')
    expect(solanaNetwork()).toEqual({
      rail: 'solana',
      network: 'devnet',
      rpcEndpoint: 'https://rpc.example/key',
    })
  })
})
