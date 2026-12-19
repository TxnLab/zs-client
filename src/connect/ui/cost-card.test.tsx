/* @vitest-environment jsdom */
import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { FundingPrice } from '../fund'
import { TOP_UP_SWAP_ASIDE, topUpAlgoRow } from '../top-up-copy'
import { CostCard, type CostCardCopy } from './cost-card'
import { costSummary } from './cost-summary'

afterEach(cleanup)

// A top-up that also refills the card's fee float and converts USDC first, so
// every row Details can show is there.
const PRICE: FundingPrice = {
  plan: {
    legs: [],
    transactions: 0,
    fee: 0n,
    algoFromMain: 2_000n,
    usdcFromMain: 500_000n,
  },
  swapAlgo: 1_000_000n,
  swapUsdc: 210_000n,
  swapAlgoBought: 1_030_000n,
  usdcFromMain: 710_000n,
  algoChange: 1_028_000n,
  maxTargetUsdc: 0n,
  refusal: null,
}

// Not the popup's sentences: the card must render whatever the caller passes.
const COPY: CostCardCopy = {
  algoRow: (price) => ({
    term: 'Fee float refill',
    aside: `Refills ${price.plan.algoFromMain} µALGO of fees.`,
  }),
  swapAside: 'Some USDC tops your ALGO up first.',
}

function renderCard(open: boolean, onToggle = vi.fn()) {
  const view = render(
    <CostCard
      price={PRICE}
      algoUsdPrice={0.2}
      copy={COPY}
      open={open}
      onToggle={onToggle}
      detailsId="cost-details"
    />,
  )
  return { view, onToggle }
}

describe('CostCard', () => {
  it('shows the total and its note', () => {
    const { view } = renderCard(false)
    expect(view.getByText('Leaves your account, at most')).toBeTruthy()
    const { total, note } = costSummary(PRICE, 0.2)
    expect(view.getByText(total)).toBeTruthy()
    expect(note).not.toBeNull()
    expect(view.getByText(note!)).toBeTruthy()
  })

  it('keeps Details closed while open is false', () => {
    const { view } = renderCard(false)
    const toggle = view.getByRole('button', { name: /Details/ })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(toggle.getAttribute('aria-controls')).toBeNull()
    expect(view.queryByText('To the app')).toBeNull()
    expect(view.container.querySelector('#cost-details')).toBeNull()
  })

  it('shows the rows, in the caller’s words, while open is true', () => {
    const { view } = renderCard(true)
    const toggle = view.getByRole('button', { name: /Details/ })
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(toggle.getAttribute('aria-controls')).toBe('cost-details')
    expect(view.container.querySelector('#cost-details')).toBeTruthy()
    expect(view.getByText('To the app').nextElementSibling?.textContent).toBe('$0.50')
    expect(view.getByText('Fee float refill').nextElementSibling?.textContent).toBe('0.002 ALGO')
    expect(view.getByText('Refills 2000 µALGO of fees.')).toBeTruthy()
    expect(view.getByText('Converted to ALGO first')).toBeTruthy()
    expect(view.getByText('Some USDC tops your ALGO up first.')).toBeTruthy()
    expect(view.queryByText('Setup deposit')).toBeNull()
    expect(view.queryByText('Network fees')).toBeNull()
  })

  it('leaves the open state to the caller', () => {
    const { view, onToggle } = renderCard(false)
    fireEvent.click(view.getByRole('button', { name: /Details/ }))
    expect(onToggle).toHaveBeenCalledTimes(1)
    expect(view.queryByText('To the app')).toBeNull()
  })
})

// A Settings top-up of $5 to a card funded for two slots, its quota box paid
// for: the planner adds two slots of 115,300, so the ALGO row is a setup
// deposit, worded for a deposit that is short rather than gone.
describe('CostCard, a top-up to a card funded for two slots', () => {
  const TWO_SLOTS: FundingPrice = {
    plan: {
      legs: [
        { kind: 'pay-card', amount: 230_600n },
        { kind: 'pool-deposit', amount: 230_600n, optIn: false },
        { kind: 'send-usdc', amount: 5_000_000n },
      ],
      transactions: 4,
      fee: 4_000n,
      algoFromMain: 234_600n,
      usdcFromMain: 5_000_000n,
    },
    swapAlgo: 0n,
    swapUsdc: 0n,
    swapAlgoBought: 0n,
    usdcFromMain: 5_000_000n,
    algoChange: -234_600n,
    maxTargetUsdc: 12_000_000n,
    refusal: null,
  }

  it('names the ALGO that leaves a setup deposit, and says the deposit is short', () => {
    const view = render(
      <CostCard
        price={TWO_SLOTS}
        algoUsdPrice={null}
        copy={{ algoRow: topUpAlgoRow, swapAside: TOP_UP_SWAP_ASIDE }}
        open
        onToggle={vi.fn()}
        detailsId="cost-details"
      />,
    )
    expect(view.getByText('$5.00 and 0.235 ALGO')).toBeTruthy()
    expect(view.getByText('To the app').nextElementSibling?.textContent).toBe('$5.00')
    expect(view.getByText('Setup deposit').nextElementSibling?.textContent).toBe('0.235 ALGO')
    expect(
      view.getByText(
        'This account’s setup deposit is short of what it needs, so this adds to it. Switch the app off later and what’s left comes back to you.',
      ),
    ).toBeTruthy()
    expect(view.queryByText('Network fees')).toBeNull()
  })
})
