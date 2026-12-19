import { describe, expect, it, vi } from 'vitest'

import { deriveEmergencyReserveMicroUsdc, deriveSpendableMicroUsdc } from './spendable.ts'
import { SpendCapError, zsSpendGuard } from './zs-spend-guard.ts'

// Leaves exactly 1000 spendable with no ALGO price seen.
const BALANCE = deriveEmergencyReserveMicroUsdc(null) + 1000n

function setup(read: () => Promise<bigint> = async () => BALANCE) {
  let price: number | null = null
  const readUsdc = vi.fn(read)
  const guard = zsSpendGuard({
    readUsdc,
    spendable: (usdc) => deriveSpendableMicroUsdc(usdc, price),
  })
  return {
    guard,
    readUsdc,
    setPrice(p: number | null) {
      price = p
    },
  }
}

describe('zsSpendGuard', () => {
  it('refuses a ticket over the spendable balance, and allows one equal to it', async () => {
    const { guard } = setup()
    await guard.refresh()
    expect(() => guard.reserve('t1', 1001)).toThrow(SpendCapError)
    expect(() => guard.reserve('t1', 1000)).not.toThrow()
    expect(() => guard.reserve('t1', 1000.5)).toThrow(SpendCapError)
  })

  it('says what was spendable and what was wanted', async () => {
    const { guard } = setup()
    await guard.refresh()
    expect(() => guard.reserve('t1', 1001)).toThrow(
      expect.objectContaining({ spendable: 1000n, wanted: 1001n }),
    )
  })

  // The chain refuses an open the balance can't fund; the guard needn't.
  it('counts nothing in flight', async () => {
    const { guard } = setup()
    await guard.refresh()
    guard.reserve('t1', 1000)
    expect(() => guard.reserve('t2', 1000)).not.toThrow()
  })

  it('checks the advisory estimate the same way', async () => {
    const { guard } = setup()
    await guard.refresh()
    expect(() => guard.admit(1001)).toThrow(SpendCapError)
    expect(() => guard.admit(1000)).not.toThrow()
  })

  it('holds back the swap-fuel reserve at the last-seen ALGO price', async () => {
    const { guard, setPrice } = setup()
    await guard.refresh()
    setPrice(1000)
    expect(() => guard.reserve('t1', 1)).toThrow(SpendCapError)
    // A free ticket still passes on a balance all held back.
    expect(() => guard.reserve('t2', 0)).not.toThrow()
  })

  it('decides on the latest read', async () => {
    let usdc = BALANCE
    const { guard, readUsdc } = setup(async () => usdc)
    await guard.refresh()
    usdc = BALANCE + 500n
    expect(() => guard.reserve('t1', 1500)).toThrow(SpendCapError)
    await guard.refresh()
    expect(() => guard.reserve('t1', 1500)).not.toThrow()
    expect(readUsdc).toHaveBeenCalledTimes(2)
  })

  it('allows with no read yet, and after a failed one', async () => {
    let fail = false
    const { guard } = setup(async () => {
      if (fail) throw new Error('algod down')
      return 0n
    })
    expect(() => guard.reserve('t1', 5000)).not.toThrow()
    await guard.refresh()
    expect(() => guard.reserve('t1', 5000)).toThrow(SpendCapError)
    fail = true
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await guard.refresh()
    expect(() => guard.reserve('t1', 5000)).not.toThrow()
  })

  it('leaves a price that is not a number to the open', async () => {
    const { guard } = setup(async () => 0n)
    await guard.refresh()
    expect(() => guard.reserve('t1', Number.NaN)).not.toThrow()
    expect(() => guard.admit(Number.POSITIVE_INFINITY)).not.toThrow()
  })
})
