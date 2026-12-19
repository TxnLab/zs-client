import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { SessionProvider, useSession } from './session-provider'

// jsdom has no SharedWorker and no useful Worker implementation. The
// provider's init useEffect will attempt to connect and fail asynchronously;
// that is expected and surfaces as `vaultError` once the effect resolves.
// This test asserts the pre-effect render: the tree mounts, the sentinel
// appears, and `useSession()` returns its synchronous defaults. We do not
// wait for the init effect to complete — there is no worker to connect to.

function TestConsumer() {
  const session = useSession()
  return (
    <div>
      <span data-testid="sentinel">mounted</span>
      <span data-testid="ready">{String(session.ready)}</span>
      <span data-testid="address">{session.address ?? 'null'}</span>
      <span data-testid="vault-error">{session.vaultError ? session.vaultError.kind : 'null'}</span>
    </div>
  )
}

describe('<SessionProvider>', () => {
  it('mounts without throwing and exposes synchronous defaults', () => {
    expect(() =>
      render(
        <SessionProvider>
          <TestConsumer />
        </SessionProvider>,
      ),
    ).not.toThrow()

    expect(screen.getByTestId('sentinel').textContent).toBe('mounted')
    expect(screen.getByTestId('ready').textContent).toBe('false')
    expect(screen.getByTestId('address').textContent).toBe('null')
    expect(screen.getByTestId('vault-error').textContent).toBe('null')
  })
})
