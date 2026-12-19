import { describe, expect, it } from 'vitest'

import {
  EMERGENCY_RESERVE_MARGIN_BPS,
  FIXED_MIN_USDC_RESERVE_MICROUSDC,
  UNFREEZE_DEFICIT_MICROALGOS,
} from './convert'
import {
  deriveBalanceSplit,
  deriveEmergencyReserveMicroUsdc,
  deriveReservedMicroUsdc,
  deriveSpendableMicroUsdc,
  railSpendableMicroUsdc,
} from './spendable'

describe('railSpendableMicroUsdc', () => {
  it('holds the swap-fuel reserve back on Algorand only', () => {
    const usdc = FIXED_MIN_USDC_RESERVE_MICROUSDC + 1000n
    expect(railSpendableMicroUsdc('algorand', usdc, null)).toBe(1000n)
    expect(railSpendableMicroUsdc('algorand', usdc, 5)).toBe(deriveSpendableMicroUsdc(usdc, 5))
    expect(railSpendableMicroUsdc('solana', usdc, null)).toBe(usdc)
    expect(railSpendableMicroUsdc('solana', usdc, 5)).toBe(usdc)
    expect(railSpendableMicroUsdc('solana', 1n, 5)).toBe(1n)
  })
})

describe('deriveEmergencyReserveMicroUsdc', () => {
  it('falls back to the fixed floor at cold start (null rate)', () => {
    expect(deriveEmergencyReserveMicroUsdc(null)).toBe(FIXED_MIN_USDC_RESERVE_MICROUSDC)
  })

  it('falls back to the floor for non-finite / non-positive rates', () => {
    expect(deriveEmergencyReserveMicroUsdc(0)).toBe(FIXED_MIN_USDC_RESERVE_MICROUSDC)
    expect(deriveEmergencyReserveMicroUsdc(-1)).toBe(FIXED_MIN_USDC_RESERVE_MICROUSDC)
    expect(deriveEmergencyReserveMicroUsdc(Number.NaN)).toBe(FIXED_MIN_USDC_RESERVE_MICROUSDC)
  })

  it('floor branch: low ALGO price keeps the reserve pinned at the floor', () => {
    // $0.18/ALGO × 0.2 ALGO × 1.25 = $0.045 < $0.10 floor.
    expect(deriveEmergencyReserveMicroUsdc(0.18)).toBe(FIXED_MIN_USDC_RESERVE_MICROUSDC)
  })

  it('floor still wins at the $0.40 break-even (the impl compares strictly)', () => {
    // $0.40/ALGO × 0.2 ALGO × 1.25 = $0.10 exactly — equal, not greater, so the
    // floor is returned. This is the crossover the whole pair is calibrated on.
    expect(deriveEmergencyReserveMicroUsdc(0.4)).toBe(FIXED_MIN_USDC_RESERVE_MICROUSDC)
  })

  it('peg branch: high ALGO price lifts the reserve above the floor with margin', () => {
    // $0.80/ALGO × 0.2 ALGO = $0.16 → ×1.25 margin = $0.20 = 200_000 microUSDC.
    const microUsdcPerAlgo = 800_000n
    const expected = (UNFREEZE_DEFICIT_MICROALGOS * microUsdcPerAlgo) / 1_000_000n // 160_000
    const withMargin = (expected * EMERGENCY_RESERVE_MARGIN_BPS) / 10_000n // 200_000
    expect(deriveEmergencyReserveMicroUsdc(0.8)).toBe(withMargin)
    expect(deriveEmergencyReserveMicroUsdc(0.8)).toBeGreaterThan(FIXED_MIN_USDC_RESERVE_MICROUSDC)
  })

  it('peg branch: scales with a pessimistic $1.00/ALGO rate', () => {
    // $1.00/ALGO × 0.2 ALGO × 1.25 = $0.25.
    expect(deriveEmergencyReserveMicroUsdc(1)).toBe(250_000n)
  })
})

describe('deriveSpendableMicroUsdc', () => {
  it('subtracts the reserve from the raw balance', () => {
    // $5.00 balance, floor reserve $0.10 → $4.90 spendable.
    expect(deriveSpendableMicroUsdc(5_000_000n, null)).toBe(4_900_000n)
  })

  it('floors at 0 when the reserve exceeds the balance', () => {
    expect(deriveSpendableMicroUsdc(50_000n, null)).toBe(0n)
  })

  it('floors at 0 for an exactly-reserve balance', () => {
    expect(deriveSpendableMicroUsdc(FIXED_MIN_USDC_RESERVE_MICROUSDC, null)).toBe(0n)
  })

  it('uses the pegged reserve when a high rate is seen', () => {
    // reserve at $0.80/ALGO = $0.20; $5 balance → $4.80 spendable.
    expect(deriveSpendableMicroUsdc(5_000_000n, 0.8)).toBe(4_800_000n)
  })
})

describe('deriveReservedMicroUsdc', () => {
  it('is the whole reserve once the balance clears it', () => {
    // $16.16 balance → the full $0.10 floor reserve is held back.
    expect(deriveReservedMicroUsdc(16_160_000n, null)).toBe(FIXED_MIN_USDC_RESERVE_MICROUSDC)
  })

  it('is the WHOLE balance in the sub-reserve band, never the constant', () => {
    // The disclosure defect this exists to prevent: a $0.07 account must read
    // "$0.07 reserved", not "$0.10 reserved" against a $0.07 balance.
    expect(deriveReservedMicroUsdc(70_000n, null)).toBe(70_000n)
  })

  it('is 0 at a $0 balance', () => {
    expect(deriveReservedMicroUsdc(0n, null)).toBe(0n)
  })

  it('is the full reserve at an exactly-reserve balance', () => {
    expect(deriveReservedMicroUsdc(FIXED_MIN_USDC_RESERVE_MICROUSDC, null)).toBe(
      FIXED_MIN_USDC_RESERVE_MICROUSDC,
    )
  })

  it('tracks the pegged reserve when a high rate is seen', () => {
    // reserve at $0.80/ALGO = $0.20 — above it, held back in full; below, all of it.
    expect(deriveReservedMicroUsdc(5_000_000n, 0.8)).toBe(200_000n)
    expect(deriveReservedMicroUsdc(150_000n, 0.8)).toBe(150_000n)
  })

  it('complements spendable exactly, in every band', () => {
    // The three displayed figures reconcile by construction: raw − reserved === spendable.
    for (const rate of [null, 0.18, 0.8, 1]) {
      for (const raw of [0n, 1n, 70_000n, 100_000n, 150_000n, 5_000_000n, 16_160_000n]) {
        expect(raw - deriveReservedMicroUsdc(raw, rate)).toBe(deriveSpendableMicroUsdc(raw, rate))
      }
    }
  })
})

describe('deriveBalanceSplit', () => {
  // The boundary the onboarding celebration branches on: > 0 spendable earns
  // "You're funded", 0 gets "Setup complete — you're on free models". It must be
  // the SAME predicate the gates use, or the celebration contradicts the chip
  // one click later — which is the defect the split exists to remove.
  it('puts an exactly-reserve balance on the wrong side of "funded"', () => {
    // Every cent of it is fee reserve: nothing to spend, so nothing to celebrate.
    const at = deriveBalanceSplit(FIXED_MIN_USDC_RESERVE_MICROUSDC, null)
    expect(at.spendable).toBe(0n)
    expect(at.reserved).toBe(FIXED_MIN_USDC_RESERVE_MICROUSDC)
    // ...and it is owed nothing, which is why the display floors the ask at a
    // cent rather than printing "add $0.00".
    expect(at.shortfall).toBe(0n)
  })

  it('flips to funded one micro-USDC above the reserve', () => {
    const above = deriveBalanceSplit(FIXED_MIN_USDC_RESERVE_MICROUSDC + 1n, null)
    expect(above.spendable).toBe(1n)
    expect(above.reserved).toBe(FIXED_MIN_USDC_RESERVE_MICROUSDC)
    expect(above.shortfall).toBe(0n)
  })

  it('names the gap to the reserve, never a negative one', () => {
    // $0.07 against the $0.10 floor → "add $0.03".
    expect(deriveBalanceSplit(70_000n, null).shortfall).toBe(30_000n)
    // A landed-nothing account is owed the whole reserve...
    expect(deriveBalanceSplit(0n, null).shortfall).toBe(FIXED_MIN_USDC_RESERVE_MICROUSDC)
    // ...and a funded one is owed nothing. The hand-rolled expression this
    // replaced (`reserve − raw`) returned −$4.90 here, safe only because its one
    // caller read it behind a `spendable === 0n` check.
    expect(deriveBalanceSplit(5_000_000n, null).shortfall).toBe(0n)
  })

  it('measures against the pegged reserve when a high rate is seen', () => {
    // reserve at $0.80/ALGO = $0.20, so $0.15 is still entirely reserve.
    const split = deriveBalanceSplit(150_000n, 0.8)
    expect(split.reserve).toBe(200_000n)
    expect(split.spendable).toBe(0n)
    expect(split.reserved).toBe(150_000n)
    expect(split.shortfall).toBe(50_000n)
  })

  it('agrees with the standalone helpers the gates still call', () => {
    // The hoist must not become a second opinion: sidebar/gates read the single
    // -figure helpers, the celebration and deposit modal read the split.
    for (const rate of [null, 0.18, 0.8, 1]) {
      for (const raw of [0n, 1n, 70_000n, 100_000n, 150_000n, 5_000_000n, 16_160_000n]) {
        const split = deriveBalanceSplit(raw, rate)
        expect(split.spendable).toBe(deriveSpendableMicroUsdc(raw, rate))
        expect(split.reserved).toBe(deriveReservedMicroUsdc(raw, rate))
        expect(split.reserve).toBe(deriveEmergencyReserveMicroUsdc(rate))
        // Reconciles against the balance above it, in every band.
        expect(split.spendable + split.reserved).toBe(raw)
        // Shortfall and spendable are never both non-zero.
        expect(split.shortfall === 0n || split.spendable === 0n).toBe(true)
      }
    }
  })
})
