/* @vitest-environment jsdom */
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type Session = {
  client: object | null
  address: string | null
  credentialId: string | null
  sign: unknown
}
let session: Session
let rail: 'algorand' | 'solana'
const grantList = vi.fn((_props: unknown) => <p>grants</p>)
const oldAccountList = vi.fn((_props: unknown) => <p>old accounts</p>)

vi.mock('../../auth/session-provider', () => ({ useSession: () => session }))
vi.mock('../../rail/rail', () => ({ getRail: () => rail }))
vi.mock('../../algorand/algod', () => ({ resolveAlgodConfig: () => ({ network: 'testnet' }) }))
vi.mock('./grant-list', () => ({ GrantList: (props: unknown) => grantList(props) }))
vi.mock('./old-account-list', () => ({ OldAccountList: (props: unknown) => oldAccountList(props) }))

const { AppAccountsSection } = await import('./app-accounts-section')

beforeEach(() => {
  vi.clearAllMocks()
  session = { client: {}, address: 'MAIN', credentialId: 'cred', sign: vi.fn() }
  rail = 'algorand'
})
afterEach(cleanup)

// Each list's own behaviour is in ./grant-list.test and ./old-account-list.test.
describe('AppAccountsSection', () => {
  it('renders nothing without a session', () => {
    session = { ...session, client: null, address: null, credentialId: null }
    expect(render(<AppAccountsSection />).container.innerHTML).toBe('')
  })

  it('says so on the Solana rail and reads neither list', () => {
    rail = 'solana'
    render(<AppAccountsSection />)
    expect(
      screen.getByText(
        'This passkey pays on Solana. Apps can only connect to an account that pays on Algorand.',
      ),
    ).toBeTruthy()
    expect(grantList).not.toHaveBeenCalled()
    expect(oldAccountList).not.toHaveBeenCalled()
  })

  it('lists the grants, then the old accounts, for the same account and network', () => {
    const { container } = render(<AppAccountsSection />)
    expect(container.textContent).toMatch(/An app can spend its own amount and nothing else/)
    expect(container.textContent).toMatch(/grantsold accounts$/)
    const props = {
      client: session.client,
      sign: session.sign,
      mainAddress: 'MAIN',
      credentialId: 'cred',
      network: 'testnet',
    }
    expect(grantList).toHaveBeenCalledWith(props)
    expect(oldAccountList).toHaveBeenCalledWith(props)
  })
})
