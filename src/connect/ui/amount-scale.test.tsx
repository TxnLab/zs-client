import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { formatUsdExact, parseUsdAmount } from '../amount'
import {
  AmountScale,
  amountScaleRange,
  askedMark,
  snapToScale,
  type AmountScaleRange,
} from './amount-scale'

afterEach(cleanup)

describe('amountScaleRange', () => {
  // The ruler ends at the figure "Up to" shows, not at the limit to the
  // micro-dollar: a drag to the end must be an amount Approve takes, and the
  // one the user reads beside it.
  it('ends at the limit as the sheet writes it, rounded down', () => {
    expect(amountScaleRange(0n, 4_939_999n)?.hi).toBe(4_930_000n)
    expect(amountScaleRange(0n, 123_999n)?.hi).toBe(123_000n)
  })

  it.each([
    ['thirty cents', 300_000n, 10_000n, 100_000n],
    ['$1.21', 1_210_000n, 50_000n, 500_000n],
    ['$4.93', 4_930_000n, 100_000n, 1_000_000n],
    ['ten dollars', 10_000_000n, 200_000n, 1_000_000n],
    ['fifty dollars', 50_000_000n, 1_000_000n, 10_000_000n],
    ['$1,234', 1_234_000_000n, 50_000_000n, 500_000_000n],
  ])('steps %s in round amounts that keep the ticks apart', (_name, max, step, major) => {
    const range = amountScaleRange(0n, max)!
    expect(range.step).toBe(step)
    expect(range.major).toBe(major)
    expect(range.hi / range.step).toBeLessThanOrEqual(56n)
  })

  // Fifty-six ticks is the most drawn: a 56-cent limit still steps in cents,
  // and one cent more moves to two-cent steps.
  it('moves to a wider step only past fifty-six ticks', () => {
    expect(amountScaleRange(0n, 560_000n)?.step).toBe(10_000n)
    expect(amountScaleRange(0n, 570_000n)?.step).toBe(20_000n)
  })

  it('never steps in less than a cent', () => {
    expect(amountScaleRange(0n, 50_000n)?.step).toBe(10_000n)
  })

  it('starts a new card one step up, and a card that holds something at what it holds', () => {
    expect(amountScaleRange(0n, 4_930_000n)?.lo).toBe(100_000n)
    expect(amountScaleRange(250_000n, 1_210_000n)?.lo).toBe(250_000n)
  })

  it.each([
    ['the account can give nothing', 0n, 0n],
    ['the limit is under one step', 0n, 5_000n],
    ['the card already holds the limit', 1_210_000n, 1_210_000n],
    ['the card holds more than the limit', 2_000_000n, 1_210_000n],
    ['the limit is more than the field can take', 0n, 10_000_000_000_000n],
  ])('is null when %s', (_name, held, max) => {
    expect(amountScaleRange(held, max)).toBeNull()
  })

  // The invariant the ruler must hold for any account: whatever point is
  // picked, the text it writes parses back to an amount from what the card
  // holds up to the limit, and never past the account's real maximum.
  it('only ever offers amounts from what the card holds up to the limit', () => {
    let seed = 0x2545f491
    const next = (below: number) => {
      seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0
      return seed % below
    }
    let rulers = 0
    for (let i = 0; i < 2_000; i++) {
      const max = BigInt(next(10 ** (1 + next(9))))
      const held = next(3) === 0 ? BigInt(next(Number(max) + 2)) : 0n
      const range = amountScaleRange(held, max)
      if (range === null) continue
      rulers++
      expect(range.hi).toBeLessThanOrEqual(max)
      expect(range.lo).toBeGreaterThanOrEqual(held)
      expect(range.lo).toBeLessThan(range.hi)
      expect(range.step).toBeGreaterThanOrEqual(10_000n)
      expect(range.hi / range.step).toBeLessThanOrEqual(56n)
      for (let j = 0; j < 20; j++) {
        const raw = BigInt(next(Number(range.hi) + 50_000))
        const picked = snapToScale(raw, range)
        expect(picked).toBeGreaterThanOrEqual(range.lo)
        expect(picked).toBeLessThanOrEqual(range.hi)
        expect(parseUsdAmount(formatUsdExact(picked))).toBe(picked)
      }
    }
    expect(rulers).toBeGreaterThan(500)
  })
})

describe('askedMark', () => {
  it.each([
    ['an amount between what the card holds and the limit', 500_000n, 250_000n, 5_000_000n],
    ['exactly what the card holds', 250_000n, 250_000n, 5_000_000n],
    ['exactly the limit', 5_000_000n, 250_000n, 5_000_000n],
  ])('marks %s', (_name, cap, held, max) => {
    expect(askedMark(cap, held, max)).toBe(cap)
  })

  it.each([
    ['no amount', null, 0n, 5_000_000n],
    ['nothing', 0n, 0n, 5_000_000n],
    ['less than the card holds', 249_999n, 250_000n, 5_000_000n],
    ['more than the limit', 5_000_001n, 250_000n, 5_000_000n],
  ])('marks nothing when the app asked for %s', (_name, cap, held, max) => {
    expect(askedMark(cap, held, max)).toBeNull()
  })
})

describe('snapToScale', () => {
  const range: AmountScaleRange = {
    lo: 100_000n,
    hi: 4_930_000n,
    step: 100_000n,
    major: 1_000_000n,
  }

  it('rounds a point exactly between two steps up, and one just under it down', () => {
    expect(snapToScale(350_000n, range)).toBe(400_000n)
    expect(snapToScale(349_999n, range)).toBe(300_000n)
  })

  // $4.915 is as far from the $4.90 step as from the $4.93 limit. The step
  // wins a tie: the end is taken only when it is strictly nearer.
  it('gives a tie between the last step and the end to the step', () => {
    expect(snapToScale(4_915_000n, range)).toBe(4_900_000n)
  })

  it('returns the low end itself for a point on it, though it is off the steps', () => {
    expect(
      snapToScale(15_000n, { lo: 15_000n, hi: 100_000n, step: 10_000n, major: 100_000n }),
    ).toBe(15_000n)
  })

  it.each([
    [1_340_000n, 1_300_000n],
    [1_350_000n, 1_400_000n],
    [4_900_000n, 4_900_000n],
  ])('takes %s to the nearest step, %s', (raw, snapped) => {
    expect(snapToScale(raw, range)).toBe(snapped)
  })

  it('stops at the ends', () => {
    expect(snapToScale(0n, range)).toBe(100_000n)
    expect(snapToScale(40_000n, range)).toBe(100_000n)
    expect(snapToScale(4_930_000n, range)).toBe(4_930_000n)
    expect(snapToScale(9_000_000n, range)).toBe(4_930_000n)
  })

  // The limit is rarely on a step. Rounding to steps alone would leave the
  // last few cents unreachable by a drag, or reach past the limit.
  it('takes a point nearer the end than the last step to the end', () => {
    expect(snapToScale(4_914_000n, range)).toBe(4_900_000n)
    expect(snapToScale(4_916_000n, range)).toBe(4_930_000n)
    expect(snapToScale(4_960_000n, { ...range, hi: 4_980_000n })).toBe(4_980_000n)
  })

  it('never goes under what the card holds', () => {
    const held = { lo: 250_000n, hi: 1_210_000n, step: 50_000n, major: 500_000n }
    expect(snapToScale(210_000n, held)).toBe(250_000n)
    expect(snapToScale(260_000n, held)).toBe(250_000n)
    expect(snapToScale(280_000n, held)).toBe(300_000n)
  })
})

describe('AmountScale', () => {
  const range = amountScaleRange(0n, 4_930_000n)!

  function mount(over: Partial<Parameters<typeof AmountScale>[0]> = {}) {
    const onChange = vi.fn()
    const view = render(
      <AmountScale
        range={range}
        value={1_000_000n}
        asked={1_000_000n}
        label="Amount"
        onChange={onChange}
        {...over}
      />,
    )
    const track = view.getByTestId('amount-scale')
    // jsdom lays nothing out: the ruler is 400 wide, starting at 100.
    track.getBoundingClientRect = () =>
      ({ left: 100, width: 400, top: 0, height: 40, right: 500, bottom: 40 }) as DOMRect
    return { view, onChange, track, slider: view.getByRole('slider') as HTMLInputElement }
  }

  const press = (el: Element, type: string, clientX: number, button = 0) =>
    fireEvent(el, new MouseEvent(type, { bubbles: true, cancelable: true, clientX, button }))

  it('is a slider that reads its amount in dollars', () => {
    const { slider } = mount()
    expect(slider.getAttribute('aria-label')).toBe('Amount')
    expect(slider.getAttribute('aria-valuetext')).toBe('$1.00')
  })

  it('writes the amount under the pointer into the field, to the step', () => {
    const { track, onChange } = mount()
    // Halfway along a ruler that ends at $4.93 is $2.465.
    press(track, 'pointerdown', 300)
    expect(onChange).toHaveBeenLastCalledWith('2.50')
    press(track, 'pointerdown', 100)
    expect(onChange).toHaveBeenLastCalledWith('0.10')
    press(track, 'pointerdown', 500)
    expect(onChange).toHaveBeenLastCalledWith('4.93')
    press(track, 'pointerdown', 9_999)
    expect(onChange).toHaveBeenLastCalledWith('4.93')
  })

  it('follows a drag only while the pointer is held', () => {
    const { track, onChange } = mount()
    press(track, 'pointermove', 300)
    expect(onChange).not.toHaveBeenCalled()
    ;(track as HTMLElement).hasPointerCapture = () => true
    press(track, 'pointermove', 300)
    expect(onChange).toHaveBeenLastCalledWith('2.50')
  })

  it('ignores any button but the main one', () => {
    const { track, onChange } = mount()
    press(track, 'pointerdown', 300, 2)
    expect(onChange).not.toHaveBeenCalled()
  })

  it('steps with the keyboard, and reaches an end that is not on a step', () => {
    const { slider, onChange } = mount()
    expect(slider.min).toBe('1')
    expect(slider.max).toBe('50')
    expect(slider.value).toBe('10')
    fireEvent.change(slider, { target: { value: '11' } })
    expect(onChange).toHaveBeenLastCalledWith('1.10')
    fireEvent.change(slider, { target: { value: '50' } })
    expect(onChange).toHaveBeenLastCalledWith('4.93')
  })

  // $4.93 is past the last step, $4.90. Counted to the nearest step the input
  // would sit on 49, and one arrow press down from the limit would skip $4.90.
  it('sits on its own end when the amount is the limit', () => {
    expect(mount({ value: 4_930_000n }).slider.value).toBe('50')
    cleanup()
    expect(mount({ value: 9_000_000n }).slider.value).toBe('50')
    cleanup()
    expect(mount({ value: 0n }).slider.value).toBe('1')
  })

  it('reaches what the card holds at the low end, though it is not on a step', () => {
    const held = amountScaleRange(250_000n, 1_210_000n)!
    const { slider, onChange } = mount({ range: held, value: 600_000n, asked: null })
    expect(slider.min).toBe('5')
    fireEvent.change(slider, { target: { value: '5' } })
    expect(onChange).toHaveBeenLastCalledWith('0.25')
  })

  it('puts the needle where the amount in the field is', () => {
    const { view } = mount({ value: 2_465_000n })
    expect(view.getByTestId('amount-scale-needle').style.left).toBe('50%')
  })

  it('keeps the needle on the ruler for an amount past either end, or none', () => {
    expect(mount({ value: 9_000_000n }).view.getByTestId('amount-scale-needle').style.left).toBe(
      '100%',
    )
    cleanup()
    const none = mount({ value: null })
    expect(none.view.getByTestId('amount-scale-needle').style.left).toBe(
      `${Number((100_000n * 100_000n) / 4_930_000n) / 1_000}%`,
    )
  })

  // A typed amount can sit past either end of the ruler, and Approve acts on
  // it. The slider's spoken value is that amount, never the needle's place:
  // read out as "$4.93" while $4.935 is approved, it would understate it.
  it('reads out the amount in the field, wherever the needle has to stop', () => {
    expect(mount({ value: 4_935_000n }).slider.getAttribute('aria-valuetext')).toBe('$4.935')
    cleanup()
    expect(mount({ value: 50_000n }).slider.getAttribute('aria-valuetext')).toBe('$0.05')
    cleanup()
    expect(mount({ value: null }).slider.getAttribute('aria-valuetext')).toBe('No amount')
  })

  it('marks what the app asked for where that sits on the ruler, and nothing when told none', () => {
    expect(mount({ asked: 2_465_000n }).view.getByTestId('amount-scale-asked').style.left).toBe(
      '50%',
    )
    cleanup()
    expect(mount({ asked: null }).view.queryByTestId('amount-scale-asked')).toBeNull()
  })

  // $4.96 is between the last step and a $4.98 limit. Were the input already
  // on its last value there, the up arrow would change nothing and the limit
  // could not be reached from the keyboard.
  it('leaves an arrow press between an off-step amount and the end beside it', () => {
    const top = { ...range, hi: 4_980_000n }
    const high = mount({ range: top, value: 4_960_000n })
    expect(high.slider.max).toBe('50')
    expect(high.slider.value).toBe('49')
    fireEvent.change(high.slider, { target: { value: '50' } })
    expect(high.onChange).toHaveBeenLastCalledWith('4.98')
    cleanup()
    const held = amountScaleRange(260_000n, 1_210_000n)!
    const low = mount({ range: held, value: 270_000n, asked: null })
    expect(low.slider.min).toBe('5')
    expect(low.slider.value).toBe('6')
    fireEvent.change(low.slider, { target: { value: '5' } })
    expect(low.onChange).toHaveBeenLastCalledWith('0.26')
  })

  // The card's balance can't go down, and what it holds is rarely on a step.
  it('never writes less than what the card holds, from the pointer or the keys', () => {
    const held = amountScaleRange(260_000n, 1_210_000n)!
    expect(held.step).toBe(50_000n)
    const { track, slider, onChange } = mount({ range: held, value: 600_000n, asked: null })
    // 22% along a ruler ending at $1.21 is $0.2662, nearest the $0.25 step.
    press(track, 'pointerdown', 188)
    expect(onChange).toHaveBeenLastCalledWith('0.26')
    press(track, 'pointerdown', 100)
    expect(onChange).toHaveBeenLastCalledWith('0.26')
    fireEvent.change(slider, { target: { value: slider.min } })
    expect(onChange).toHaveBeenLastCalledWith('0.26')
  })

  // A pointer outside the ruler, or a ruler not yet laid out, must not write
  // an amount outside it, or throw on a width of zero.
  it('takes a pointer past either side to that end, and ignores a ruler with no width', () => {
    const { track, onChange } = mount()
    press(track, 'pointerdown', -500)
    expect(onChange).toHaveBeenLastCalledWith('0.10')
    press(track, 'pointerdown', 5_000)
    expect(onChange).toHaveBeenLastCalledWith('4.93')
    onChange.mockClear()
    track.getBoundingClientRect = () =>
      ({ left: 100, width: 0, top: 0, height: 40, right: 100, bottom: 40 }) as DOMRect
    expect(() => press(track, 'pointerdown', 300)).not.toThrow()
    expect(onChange).not.toHaveBeenCalled()
  })

  // What makes it a drag and not a click: the pointer is held, so moves past
  // the ruler's edge still count; the press does not start a text selection;
  // and focus lands on the slider, so the arrow keys carry on from where the
  // drag stopped.
  it('holds the pointer, keeps the press from selecting text, and takes focus', () => {
    const { track, slider } = mount()
    const capture = vi.fn()
    ;(track as HTMLElement).setPointerCapture = capture
    const down = new MouseEvent('pointerdown', {
      bubbles: true,
      cancelable: true,
      clientX: 300,
      button: 0,
    })
    Object.defineProperty(down, 'pointerId', { value: 7 })
    expect(fireEvent(track, down)).toBe(false)
    expect(capture).toHaveBeenCalledWith(7)
    expect(document.activeElement).toBe(slider)
  })

  it('stops following a drag in flight once it is switched off', () => {
    const { view, track, onChange } = mount()
    ;(track as HTMLElement).hasPointerCapture = () => true
    press(track, 'pointerdown', 300)
    onChange.mockClear()
    view.rerender(
      <AmountScale
        range={range}
        value={2_500_000n}
        asked={null}
        label="Amount"
        disabled
        onChange={onChange}
      />,
    )
    press(track, 'pointermove', 400)
    expect(onChange).not.toHaveBeenCalled()
    expect(track.className).toContain('opacity-60')
    expect(track.className).not.toContain('cursor-ew-resize')
  })

  it('counts the input in whole steps, one arrow press each', () => {
    const onStep = amountScaleRange(0n, 5_000_000n)!
    const { slider } = mount({ range: onStep, value: 1_260_000n })
    expect(slider.step).toBe('1')
    // A limit on a step is the last count, not one past it.
    expect(slider.max).toBe('50')
    // $1.26 is nearest the thirteenth step.
    expect(slider.value).toBe('13')
    cleanup()
    // An amount that is the low end sits on the input's low end.
    expect(mount({ range: onStep, value: onStep.lo }).slider.value).toBe('1')
  })

  it('draws a tick at every step from nothing to the limit, a tall one at each round amount', () => {
    const onStep = amountScaleRange(0n, 5_000_000n)!
    const { track } = mount({ range: onStep, value: 1_000_000n })
    const ticks = [...track.querySelectorAll<HTMLElement>('span.w-px')]
    expect(ticks).toHaveLength(51)
    expect(ticks[0].style.left).toBe('0%')
    expect(ticks[50].style.left).toBe('100%')
    const tall = ticks.filter((t) => t.classList.contains('h-3.5'))
    expect(tall.map((t) => t.style.left)).toEqual(['0%', '20%', '40%', '60%', '80%', '100%'])
  })

  // The ruler is lit up to the amount and dim past it; the tick the needle
  // stands on is lit.
  it('lights the ticks up to the amount, the one under the needle included', () => {
    const onStep = amountScaleRange(0n, 5_000_000n)!
    const { track } = mount({ range: onStep, value: 1_000_000n })
    const ticks = [...track.querySelectorAll<HTMLElement>('span.w-px')]
    const lit = (i: number) => ticks[i].classList.contains('bg-foreground')
    expect([lit(0), lit(9), lit(10), lit(11), lit(50)]).toEqual([true, true, true, false, false])
  })

  it('does nothing while it is off', () => {
    const { track, slider, onChange } = mount({ disabled: true })
    press(track, 'pointerdown', 300)
    expect(onChange).not.toHaveBeenCalled()
    expect(slider.disabled).toBe(true)
  })
})
