/* @vitest-environment jsdom */
import { useState, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { Nfd } from '@txnlab/nfd-sdk/lookup'

const resolve = vi.fn<(id: bigint, opts: unknown) => Promise<Nfd>>()
const resolveAddress = vi.fn<(addr: string, opts: unknown) => Promise<Nfd | null>>()
const getNfdResolver =
  vi.fn<() => { resolve: typeof resolve; resolveAddress: typeof resolveAddress } | null>()
const getNfdProfileUrl = vi.fn<(name: string) => string | null>()

vi.mock('../algorand/nfd-resolver.ts', () => ({
  getNfdResolver: () => getNfdResolver(),
  getNfdProfileUrl: (name: string) => getNfdProfileUrl(name),
}))

import { NfdNameLink, OperatorNfdLabel } from './operator-nfd-label'

const OWNER = 'A'.repeat(58)
const ABBREVIATED = 'AAAA…AAAA' // abbreviateAddress(OWNER)

function Wrapper({ children }: { children: ReactNode }) {
  const [client] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } }),
  )
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>
}

function nfd(overrides: Partial<Nfd> = {}): Nfd {
  return { name: 'belt.algo', appID: 123, ...overrides }
}

beforeEach(() => {
  resolve.mockReset()
  resolveAddress.mockReset().mockResolvedValue(null)
  getNfdResolver.mockReset().mockReturnValue({ resolve, resolveAddress })
  getNfdProfileUrl.mockReset().mockImplementation((name) => `https://nfd.example/name/${name}`)
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('NfdNameLink', () => {
  it('links the name to its NFD profile, opening in a new tab', () => {
    render(<NfdNameLink nfd={nfd()} testId="label" />)
    const el = screen.getByTestId('label')
    expect(el.tagName).toBe('A')
    expect(el.textContent).toBe('belt.algo')
    expect(el.getAttribute('href')).toBe('https://nfd.example/name/belt.algo')
    expect(el.getAttribute('target')).toBe('_blank')
    expect(el.getAttribute('rel')).toContain('noopener')
  })

  it('does not let the click reach the surface it sits inside', () => {
    // Every call site is nested in something clickable (a picker card that
    // commits a model, an analytics card) — opening a profile must not also
    // trigger that action.
    const onParentClick = vi.fn()
    render(
      <div onClick={onParentClick}>
        <NfdNameLink nfd={nfd()} testId="label" />
      </div>,
    )
    fireEvent.click(screen.getByTestId('label'))
    expect(onParentClick).not.toHaveBeenCalled()
  })

  it('takes the app link colour, beating a caller colour that still styles the fallback', () => {
    // Callers pass their surface's own text colour (muted here). The anchor
    // must still read as a link, so the accent is merged last and wins; the
    // unlinked fallback keeps the caller's colour. Sizing survives either way.
    const className = 'font-mono text-xs text-muted-foreground'
    const { rerender } = render(<NfdNameLink nfd={nfd()} className={className} testId="label" />)
    const link = screen.getByTestId('label')
    expect(link.className).toContain('text-(--zs-accent)')
    expect(link.className).not.toContain('text-muted-foreground')
    expect(link.className).toContain('text-xs')

    rerender(<NfdNameLink nfd={null} fallback={ABBREVIATED} className={className} testId="label" />)
    expect(screen.getByTestId('label').className).toContain('text-muted-foreground')
  })

  it('renders the fallback as plain text when the NFD has not resolved', () => {
    render(<NfdNameLink nfd={null} fallback={ABBREVIATED} testId="label" />)
    const el = screen.getByTestId('label')
    expect(el.tagName).toBe('SPAN')
    expect(el.textContent).toBe(ABBREVIATED)
  })

  it('renders nothing when there is neither a name nor a fallback', () => {
    render(<NfdNameLink nfd={undefined} testId="label" />)
    expect(screen.queryByTestId('label')).toBeNull()
  })

  it('keeps the name unlinked on a network with no NFD profile page (localnet)', () => {
    getNfdProfileUrl.mockReturnValue(null)
    render(<NfdNameLink nfd={nfd()} testId="label" />)
    const el = screen.getByTestId('label')
    expect(el.tagName).toBe('SPAN')
    expect(el.textContent).toBe('belt.algo')
  })
})

describe('OperatorNfdLabel', () => {
  it('pairs the avatar with the linked name when the NFD sets an avatar', async () => {
    resolve.mockResolvedValue(nfd({ properties: { userDefined: { avatar: 'ipfs://QmCID' } } }))
    render(
      <Wrapper>
        <OperatorNfdLabel operator={{ nfdAppId: 123n, ownerAddr: OWNER }} testId="label" />
      </Wrapper>,
    )
    await waitFor(() => expect(screen.getByTestId('label').textContent).toBe('belt.algo'))
    expect(screen.getByTestId('label').getAttribute('href')).toBe(
      'https://nfd.example/name/belt.algo',
    )
    expect(screen.getByTestId('operator-avatar-img').getAttribute('src')).toBe(
      'https://images.nf.domains/ipfs/QmCID',
    )
  })

  it('omits the avatar entirely — no silhouette — when the NFD sets none', async () => {
    resolve.mockResolvedValue(nfd())
    render(
      <Wrapper>
        <OperatorNfdLabel operator={{ nfdAppId: 123n, ownerAddr: OWNER }} testId="label" />
      </Wrapper>,
    )
    await waitFor(() => expect(screen.getByTestId('label').textContent).toBe('belt.algo'))
    expect(screen.queryByTestId('operator-avatar-img')).toBeNull()
    expect(screen.queryByTestId('operator-avatar-fallback')).toBeNull()
  })

  it('falls back to the abbreviated owner address, unlinked, when neither NFD route resolves', async () => {
    render(
      <Wrapper>
        <OperatorNfdLabel operator={{ nfdAppId: 0n, ownerAddr: OWNER }} testId="label" />
      </Wrapper>,
    )
    await waitFor(() => expect(resolveAddress).toHaveBeenCalled())
    const el = screen.getByTestId('label')
    expect(el.tagName).toBe('SPAN')
    expect(el.textContent).toBe(ABBREVIATED)
    expect(resolve).not.toHaveBeenCalled()
  })

  // An operator that owns an NFD verified against its payout address but never
  // wrote the app id into its box is named exactly as if it had.
  it('names an operator with no nfdAppId from a reverse lookup on its owner address', async () => {
    resolveAddress.mockResolvedValue(
      nfd({
        name: 'owner.algo',
        appID: 456,
        properties: { userDefined: { avatar: 'ipfs://QmRev' } },
      }),
    )
    render(
      <Wrapper>
        <OperatorNfdLabel operator={{ nfdAppId: 0n, ownerAddr: OWNER }} testId="label" />
      </Wrapper>,
    )
    await waitFor(() => expect(screen.getByTestId('label').textContent).toBe('owner.algo'))
    const el = screen.getByTestId('label')
    expect(el.tagName).toBe('A')
    expect(el.getAttribute('href')).toBe('https://nfd.example/name/owner.algo')
    expect(screen.getByTestId('operator-avatar-img').getAttribute('src')).toBe(
      'https://images.nf.domains/ipfs/QmRev',
    )
    expect(resolveAddress).toHaveBeenCalledWith(OWNER, { view: 'full' })
    expect(resolve).not.toHaveBeenCalled()
  })
})
