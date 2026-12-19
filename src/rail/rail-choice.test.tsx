import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const session = vi.hoisted(() => ({
  credentialId: 'cred-a' as string | null,
  publicKey: new Uint8Array(32) as Uint8Array | null,
  setSelectedModel: vi.fn(async () => {}),
  provisionAlgorand: vi.fn(async () => {}),
}))
vi.mock('../auth/session-provider', () => ({ useSession: () => session }))

import { setActiveCredentialId } from '../auth/active-credential'
import { getRail, setRail } from './rail'
import { RailChoiceButtons, railChoiceDescription, railLabel, useSwitchRail } from './rail-choice'

beforeEach(() => {
  localStorage.clear()
  vi.stubEnv('VITE_ZS_SOLANA', '1')
  vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet')
  session.credentialId = 'cred-a'
  session.publicKey = new Uint8Array(32)
  session.setSelectedModel.mockClear()
  session.provisionAlgorand.mockClear()
  setActiveCredentialId('cred-a')
})

afterEach(() => {
  cleanup()
  vi.unstubAllEnvs()
  setActiveCredentialId(null)
})

function Switch({ to }: { to: 'algorand' | 'solana' }) {
  const switchRail = useSwitchRail()
  return <button onClick={() => switchRail(to)}>switch</button>
}
const choose = (to: 'algorand' | 'solana') => {
  render(<Switch to={to} />)
  fireEvent.click(screen.getByText('switch'))
  cleanup()
}

// The unlock sets up the Algorand account for every passkey not on Solana, so
// only a switch back from Solana has to.
describe('switching to Algorand', () => {
  it('sets nothing up for a passkey already on Algorand', () => {
    choose('algorand')
    expect(session.provisionAlgorand).not.toHaveBeenCalled()
  })

  it('sets the account up on a switch from Solana, once', () => {
    choose('solana')
    expect(session.provisionAlgorand).not.toHaveBeenCalled()
    choose('algorand')
    expect(session.provisionAlgorand).toHaveBeenCalledTimes(1)
    choose('algorand')
    expect(session.provisionAlgorand).toHaveBeenCalledTimes(1)
  })

  it('keeps a failed setup from escaping the click', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    setRail('solana', 'cred-a')
    session.provisionAlgorand.mockRejectedValueOnce(new Error('algod down'))
    choose('algorand')
    await act(async () => {})
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('algod down'))
    warn.mockRestore()
  })
})

// Operator ids are counters on both chains, so a pin made on one rail names an
// unrelated node on the other.
describe('switching rails', () => {
  function SettingsSwitch({ current }: { current: 'algorand' | 'solana' }) {
    const switchRail = useSwitchRail()
    return <RailChoiceButtons current={current} onChoose={switchRail} testIdPrefix="s" />
  }

  it('drops the saved model selection when the rail changes', () => {
    render(<SettingsSwitch current="algorand" />)
    fireEvent.click(screen.getByTestId('s-solana'))
    expect(getRail('cred-a')).toBe('solana')
    expect(session.setSelectedModel).toHaveBeenCalledExactlyOnceWith({
      operatorId: null,
      modelId: null,
    })
  })

  it('keeps it when the choice names the rail already paying', () => {
    render(<SettingsSwitch current="algorand" />)
    fireEvent.click(screen.getByTestId('s-algorand'))
    expect(session.setSelectedModel).not.toHaveBeenCalled()
  })

  it('drops it on a switch back to Algorand', () => {
    setRail('solana', 'cred-a')
    render(<SettingsSwitch current="solana" />)
    fireEvent.click(screen.getByTestId('s-solana'))
    expect(session.setSelectedModel).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId('s-algorand'))
    expect(getRail('cred-a')).toBe('algorand')
    expect(session.setSelectedModel).toHaveBeenCalledOnce()
  })
})

// Beside real money, Solana devnet must read as test money wherever it's offered.
describe('the labels', () => {
  it('leaves mainnet unnamed and marks devnet as test money', () => {
    render(<RailChoiceButtons current="algorand" onChoose={() => {}} testIdPrefix="s" />)
    expect(screen.getByTestId('s-algorand').textContent).toBe('Algorand')
    expect(screen.getByTestId('s-solana').textContent).toBe('Solana devnet· test money')
    expect(railChoiceDescription()).toContain('test USDC')
  })

  it('names testnet’s Algorand network', () => {
    vi.stubEnv('VITE_ALGOD_NETWORK', 'testnet')
    expect(railLabel('algorand')).toBe('Algorand testnet')
    expect(railLabel('solana')).toBe('Solana devnet')
  })

  it('names localnet’s Solana cluster as localnet, and calls nothing test money', () => {
    vi.stubEnv('VITE_ALGOD_NETWORK', 'localnet')
    expect(railLabel('solana')).toBe('Solana localnet')
    expect(railLabel('algorand')).toBe('Algorand localnet')
    expect(railChoiceDescription()).not.toContain('test USDC')
    render(<RailChoiceButtons current="algorand" onChoose={() => {}} testIdPrefix="s" />)
    expect(screen.getByTestId('s-solana').textContent).toBe('Solana localnet')
  })
})
