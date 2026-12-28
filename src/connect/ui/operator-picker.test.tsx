/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  getFavoriteOperators,
  setAllowStaging,
  setFavoriteOperators,
} from '../../operators/routing-prefs'
import { fakeOperator } from '../../test/fake-discovery'

const NOW = Date.now()
const PRICED = { inputUsdPer1m: 1, outputUsdPer1m: 1, contextWindow: 1_000 }
const op = (id: number, model = 'glm-5') => fakeOperator({ id, serves: { [model]: PRICED } }, NOW)
const down = (id: number) => fakeOperator({ id, reachable: false, reachableAsOf: undefined }, NOW)
// As discovery lists a node it has not asked since the page opened: one the
// saved catalog says answered lately, and one it says nothing about.
const saved = (id: number) =>
  fakeOperator(
    {
      id,
      serves: { 'glm-5': PRICED },
      probed: false,
      reachable: false,
      lastRefreshAt: undefined,
      reachableAsOf: NOW - 60_000,
    },
    NOW,
  )
const unasked = (id: number) =>
  fakeOperator(
    {
      id,
      protoVersion: '',
      probed: false,
      reachable: false,
      lastRefreshAt: undefined,
      reachableAsOf: undefined,
    },
    NOW,
  )

const d = vi.hoisted(() => ({
  state: { settled: false } as { settled: boolean; snapshot?: { operators: unknown[] } },
  listeners: new Set<() => void>(),
}))
vi.mock('../../operators/discovery', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../operators/discovery')>()),
  discoveryState: () => d.state,
  subscribeDiscovery: (fn: () => void) => {
    d.listeners.add(fn)
    return () => d.listeners.delete(fn)
  },
}))
vi.mock('../../operators/use-operator-nfd', () => ({ useOperatorNfd: () => ({}) }))

const { OperatorPicker, useOperatorPick } = await import('./operator-picker')

/** What discovery has found: undefined before its first answer. */
const discovered = (operators?: unknown[], settled = true) =>
  act(async () => {
    d.state = { settled, ...(operators && { snapshot: { operators } }) }
    for (const fn of d.listeners) fn()
  })

function Host({
  approved = [],
  models,
  disabled = false,
}: {
  approved?: readonly bigint[] | null
  models?: readonly string[]
  disabled?: boolean
}) {
  const pick = useOperatorPick(approved, models)
  return (
    <>
      <h2 id="heading">Whom it can pay</h2>
      <pre>{`${pick.status} ${pick.problem} ${[...pick.picked].join(',')}`}</pre>
      <OperatorPicker pick={pick} models={models} disabled={disabled} headingId="heading" />
    </>
  )
}
const state = () => document.querySelector('pre')!.textContent
const boxes = () => screen.getAllByRole('checkbox') as HTMLButtonElement[]
const box = (id: number) =>
  document.querySelector(`[data-operator-id="${id}"]`) as HTMLButtonElement
const range = (n: number) => Array.from({ length: n }, (_, i) => i + 1)
const NONE: readonly bigint[] = []

beforeEach(() => {
  localStorage.clear()
  d.state = { settled: false }
})
afterEach(cleanup)

describe('OperatorPicker', () => {
  it('says it is looking until operators are found, then lists them under its heading', async () => {
    render(<Host approved={NONE} />)
    expect(screen.getByRole('status').textContent).toBe('Looking for operators…')
    await discovered([op(3), op(9)], false)
    expect(boxes()).toHaveLength(2)
    expect(screen.getByRole('group', { name: 'Whom it can pay' })).toBeTruthy()
    expect(boxes()[0].getAttribute('aria-label')).toMatch(/^Can be paid: ./)
    expect(state()).toBe('ready null 3,9')
  })

  // An empty catalog before discovery has settled is not an answer yet.
  it('says none is answering only once discovery has settled', async () => {
    render(<Host approved={NONE} />)
    await discovered([], false)
    expect(state()).toBe('loading null ')
    await discovered([])
    expect(screen.getByRole('status').textContent).toBe(
      'No operator is answering now. This list fills in when one does.',
    )
    expect(state()).toBe('none-found null ')
  })

  it('waits for the grant to be read', async () => {
    const view = render(<Host approved={null} />)
    await discovered([op(3), op(9)])
    expect(state()).toMatch(/^loading null/)
    const approved = [9n]
    view.rerender(<Host approved={approved} />)
    expect(state()).toBe('ready null 9')
  })

  it('starts on the favorites, and changes none of them', async () => {
    setFavoriteOperators(new Set([9n]))
    render(<Host approved={NONE} />)
    await discovered([op(3), op(9)])
    expect(state()).toBe('ready null 9')
    fireEvent.click(box(9))
    fireEvent.click(box(3))
    expect(state()).toBe('ready null 3')
    expect([...getFavoriteOperators()]).toEqual([9n])
  })

  // Discovery refreshes every minute, and a click can come right after one.
  it('ticks nothing by itself once a pick has been shown', async () => {
    render(<Host approved={NONE} />)
    await discovered([op(3)])
    expect(state()).toBe('ready null 3')
    await discovered([op(3), op(4)])
    expect(state()).toBe('ready null 3')
    expect(boxes()).toHaveLength(2)
    fireEvent.click(box(4))
    await discovered([op(3), op(4), op(5)])
    expect(state()).toBe('ready null 3,4')
    expect(boxes()).toHaveLength(3)
  })

  // Approving sends every tick, so one that went off the list could be neither
  // seen nor unticked.
  it.each([
    ['one ticked to start with', () => {}, 'ready null 3,9'],
    ['one the user kept', () => fireEvent.click(box(3)), 'ready null 9'],
  ])('keeps %s on the list when it stops answering', async (_name, change, picked) => {
    render(<Host approved={NONE} />)
    await discovered([op(3), op(9)])
    change()
    await discovered([op(3), down(9)])
    expect(state()).toBe(picked)
    expect(box(9).getAttribute('aria-checked')).toBe('true')
    expect(screen.getByText('Not active now')).toBeTruthy()
    fireEvent.click(box(9))
    expect(state()).not.toContain('9')
  })

  it('starts over when the grant is read again with other operators, until the user picks', async () => {
    const view = render(<Host approved={[3n]} />)
    await discovered([op(3), op(4), op(9)])
    expect(state()).toBe('ready null 3')
    // Read again, the same.
    view.rerender(<Host approved={[3n]} />)
    expect(state()).toBe('ready null 3')
    view.rerender(<Host approved={[9n]} />)
    expect(state()).toBe('ready null 9')
    fireEvent.click(box(4))
    view.rerender(<Host approved={[3n]} />)
    expect(state()).toBe('ready null 9,4')
  })

  // The fleet is listed before any node has been asked, and the ask can take a
  // minute. Nothing may be called down before that.
  describe('before discovery has asked any node', () => {
    it('is still looking', async () => {
      render(<Host approved={NONE} />)
      await discovered([unasked(3), unasked(9)])
      expect(state()).toBe('loading null ')
      expect(screen.getByRole('status').textContent).toBe('Looking for operators…')
      await discovered([op(3), op(9)])
      expect(state()).toBe('ready null 3,9')
    })

    // The pick is held once it is shown, so one made from the saved catalog
    // would leave out an operator that has come back since, or keep to one
    // that has gone.
    it('makes no new grant’s pick from the saved catalog', async () => {
      render(<Host approved={NONE} models={['glm-5']} />)
      await discovered([saved(3), saved(4), unasked(9)])
      expect(state()).toMatch(/^loading null/)
      await discovered([down(3), op(4), op(9)])
      expect(state()).toBe('ready null 4,9')
    })

    it('does not call one the grant pays inactive, nor say the app needs another', async () => {
      const approved = [9n]
      render(<Host approved={approved} models={['glm-5']} />)
      await discovered([saved(3), unasked(9)])
      expect(state()).toMatch(/^loading null/)
      await discovered([op(3), op(9)])
      expect(state()).toBe('ready null 9')
    })

    it('goes by the saved catalog for a grant’s own when it covers them', async () => {
      const approved = [9n]
      render(<Host approved={approved} />)
      await discovered([saved(3), saved(9)])
      expect(state()).toBe('ready null 9')
      expect(boxes()).toHaveLength(2)
    })

    // Discovery never asks one the user hasn't allowed.
    it('waits for no staging node, unless the user allows them', async () => {
      const staging = (id: number) => ({ ...unasked(id), staging: true })
      const view = render(<Host approved={NONE} />)
      await discovered([staging(3), unasked(9)])
      expect(state()).toBe('loading null ')
      await discovered([staging(3), staging(9)])
      expect(state()).toBe('none-found null ')
      view.unmount()
      setAllowStaging(true)
      render(<Host approved={NONE} />)
      expect(state()).toBe('loading null ')
    })
  })

  it('holds the unticked boxes at eight, and frees them when one is unticked', async () => {
    render(<Host approved={NONE} />)
    await discovered(range(9).map((id) => op(id)))
    const off = boxes().filter((b) => b.getAttribute('aria-checked') === 'false')
    expect(off).toHaveLength(1)
    expect(off[0].disabled).toBe(true)
    expect(screen.getByText('8 is the most. Untick one to pick another.')).toBeTruthy()
    fireEvent.click(box(1))
    expect(boxes().some((b) => b.disabled)).toBe(false)
    expect(screen.queryByText(/is the most/)).toBeNull()
  })

  it('says what is wrong with a pick, in the app’s own models', async () => {
    const models = ['glm-5']
    render(<Host approved={NONE} models={models} />)
    await discovered([op(3), op(4, 'other')])
    expect(screen.getByText('Doesn’t serve the models this app needs')).toBeTruthy()
    fireEvent.click(box(3))
    expect(state()).toBe('ready serves-none 4')
    expect(screen.getByText('This app needs glm-5. Pick an operator that serves it.')).toBeTruthy()
    fireEvent.click(box(4))
    expect(screen.getByText('Pick at least one operator.')).toBeTruthy()
  })

  it('names one the grant pays that is not found by its number', async () => {
    const approved = [12n]
    render(<Host approved={approved} />)
    await discovered([op(3)])
    expect(box(12).getAttribute('aria-label')).toBe('Can be paid: Operator 12')
    expect(screen.getByText('Not active now')).toBeTruthy()
    expect(state()).toBe('ready null 12')
  })

  it('takes no tick while an approval runs', async () => {
    render(<Host approved={NONE} disabled />)
    await discovered([op(3), op(4)])
    expect(boxes().every((b) => b.disabled)).toBe(true)
  })
})
