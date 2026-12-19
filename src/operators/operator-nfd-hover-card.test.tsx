/* @vitest-environment jsdom */
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import type { Nfd } from '@txnlab/nfd-sdk/lookup'

import { NfdDetailsCard, OperatorNfdHoverCard } from './operator-nfd-hover-card'

afterEach(cleanup)

const FULL: Nfd = {
  name: 'praxidike.belt.algo',
  properties: {
    userDefined: { avatar: 'ipfs://AV', banner: 'ipfs://BN', bio: 'Cosmic AI host.' },
  },
}

describe('NfdDetailsCard', () => {
  it('renders name, bio, banner, and profile link', () => {
    render(<NfdDetailsCard nfd={FULL} profileUrl="https://app.testnet.nf.domains/name/x" />)
    expect(screen.getByTestId('nfd-details-name').textContent).toBe('praxidike.belt.algo')
    expect(screen.getByTestId('nfd-details-bio').textContent).toBe('Cosmic AI host.')
    expect((screen.getByTestId('nfd-details-banner') as HTMLImageElement).src).toBe(
      'https://images.nf.domains/ipfs/BN',
    )
    const link = screen.getByTestId('nfd-details-profile-link') as HTMLAnchorElement
    expect(link.href).toBe('https://app.testnet.nf.domains/name/x')
    expect(link.target).toBe('_blank')
  })

  it('omits bio, banner, and link when those are absent', () => {
    render(<NfdDetailsCard nfd={{ name: 'bare.algo' }} profileUrl={null} />)
    expect(screen.getByTestId('nfd-details-name').textContent).toBe('bare.algo')
    expect(screen.queryByTestId('nfd-details-bio')).toBeNull()
    expect(screen.queryByTestId('nfd-details-banner')).toBeNull()
    expect(screen.queryByTestId('nfd-details-profile-link')).toBeNull()
  })
})

describe('OperatorNfdHoverCard', () => {
  it('renders children bare with no trigger when nfd is null', () => {
    render(
      <OperatorNfdHoverCard nfd={null}>
        <span data-testid="child">avatar</span>
      </OperatorNfdHoverCard>,
    )
    expect(screen.getByTestId('child')).toBeTruthy()
    expect(screen.queryByTestId('operator-nfd-trigger')).toBeNull()
  })

  it('wraps children in a hover trigger when an nfd is present', () => {
    render(
      <OperatorNfdHoverCard nfd={FULL}>
        <span data-testid="child">avatar</span>
      </OperatorNfdHoverCard>,
    )
    const trigger = screen.getByTestId('operator-nfd-trigger')
    expect(trigger).toBeTruthy()
    expect(trigger.querySelector('[data-testid="child"]')).toBeTruthy()
  })
})
