import { renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const session = vi.hoisted(() => ({
  address: 'ALGO' as string | null,
  solanaAddress: 'SOL' as string | null,
  credentialId: 'cred-a' as string | null,
}))
vi.mock('../auth/session-provider', () => ({ useSession: () => session }))

import { setActiveCredentialId } from '../auth/active-credential'
import { usePayer } from './payer'
import { setRail } from './rail'

beforeEach(() => {
  localStorage.clear()
  vi.stubEnv('VITE_ZS_SOLANA', '1')
  vi.stubEnv('VITE_ALGOD_NETWORK', 'testnet')
  Object.assign(session, { address: 'ALGO', solanaAddress: 'SOL', credentialId: 'cred-a' })
  setActiveCredentialId('cred-a')
})

afterEach(() => {
  vi.unstubAllEnvs()
  setActiveCredentialId(null)
})

const payer = () => renderHook(() => usePayer()).result.current

describe('usePayer', () => {
  it('pays from the Algorand account until the passkey opts into Solana', () => {
    expect(payer()).toEqual({ rail: 'algorand', address: 'ALGO' })
  })

  it('pays from the chosen network’s account', () => {
    setRail('solana', 'cred-a')
    expect(payer()).toEqual({ rail: 'solana', address: 'SOL' })
    setRail('algorand', 'cred-a')
    expect(payer()).toEqual({ rail: 'algorand', address: 'ALGO' })
  })

  // The device's last choice is someone's, never this key's.
  it('pays from the Algorand account for a key unlocked with no passkey matched', () => {
    setRail('solana', null)
    session.credentialId = null
    setActiveCredentialId(null)
    expect(payer()).toEqual({ rail: 'algorand', address: 'ALGO' })
  })

  it('pays from the Algorand account in a build without the Solana rail', () => {
    vi.stubEnv('VITE_ZS_SOLANA', '')
    session.credentialId = null
    setActiveCredentialId(null)
    expect(payer()).toEqual({ rail: 'algorand', address: 'ALGO' })
  })
})
