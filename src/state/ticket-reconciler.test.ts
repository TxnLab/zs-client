import type { QueryClient } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { SETTLE_PENDING_GRACE_MS } from '@txnlab/zerosignal'

import { setActiveQueryClient } from '../operators/active-query-client.ts'
import { decideTicketAction, startTicketReconciler } from './ticket-reconciler.ts'
import { sessionCleared, settlementWindowOpened } from './conversation/slice.ts'
import { store } from './store.ts'
import type { composeRefundInactive, composeSettle } from '../algorand/escrow.ts'
import {
  PENDING_BY_OPERATOR,
  PENDING_BY_PAYER,
  STATUS_FROZEN,
  STATUS_OPEN,
  STATUS_PENDING_SETTLE,
  type TicketRecord,
} from '../algorand/ticket-box.ts'
import type { PersistedTicket } from '../persistence/index.ts'
import { base64Decode, base64Encode } from '../lib/encoding.ts'

const PAYER_ADDRESS = 'PAYER_ADDRESS'

function persisted(extra: Partial<PersistedTicket> = {}): PersistedTicket {
  const now = '2026-05-27T00:00:00.000Z'
  return {
    ticketId: base64Encode(new Uint8Array(16).fill(0x42)),
    algorandTxId: 'TXID',
    operatorId: '42',
    maxPrice: '4500',
    expiresAt: 1_700_000_000,
    payer: PAYER_ADDRESS,
    localStatus: 'open',
    conversationId: 'conv',
    messageId: 'msg',
    createdAt: now,
    updatedAt: now,
    ...extra,
  }
}

function box(extra: Partial<TicketRecord> = {}): TicketRecord {
  return {
    payer: PAYER_ADDRESS,
    operatorId: 42n,
    nodeId: 1n,
    operatorOwner: 'OWNER',
    nodeSigning: 'SIGNING',
    maxPrice: 4500n,
    openedAt: 1_700_000_000n,
    expiresAt: 1_700_000_300n,
    settlementGraceSeconds: 60n,
    status: STATUS_OPEN,
    pendingAmount: 0n,
    pendingBy: 0,
    pendingDigest: new Uint8Array(32),
    pendingTtftMs: 0n,
    pendingDecodeMs: 0n,
    pendingInputCount: 0n,
    pendingOutputCount: 0n,
    pendingOutputUsageType: 0,
    pendingAuxOutputUsageType: 0,
    pendingAuxOutputCount: 0n,
    feeBps: 0,
    discountBps: 0,
    frozenAt: 0n,
    freezeOrigin: 0,
    grantId: 0n,
    reservedSlots: new Uint8Array(15),
    ...extra,
  }
}

// deadline = expiresAt + grace = 1_700_000_300 + 60 = 1_700_000_360
const BEFORE = 1_700_000_300
const AFTER = 1_700_000_500

// Wall-clock fixtures for the settle-pending grace. The `persisted()` default
// `updatedAt` is '2026-05-27T00:00:00.000Z'; `nowMs` is a separate clock from the
// chain-time BEFORE/AFTER above, so grace state is chosen independently of the
// on-chain deadline window.
const ROW_UPDATED_MS = Date.parse('2026-05-27T00:00:00.000Z')
const NOW_PAST_GRACE = ROW_UPDATED_MS + SETTLE_PENDING_GRACE_MS + 1_000
const NOW_IN_GRACE = ROW_UPDATED_MS + 5_000

// A settle-pending row whose receipt charged 500, against an operator claim of
// 900 on the box.
const OVERCLAIMED_ROW = persisted({
  localStatus: 'settle-pending',
  amountCharged: '500',
  receiptDigestB64: base64Encode(new Uint8Array(32).fill(0xab)),
  ttftMs: '120',
  decodeMs: '777',
  inputTokens: '1',
  outputTokens: '10',
})
const OVERCLAIM_BOX = box({
  status: STATUS_PENDING_SETTLE,
  pendingBy: PENDING_BY_OPERATOR,
  pendingAmount: 900n,
  pendingDigest: new Uint8Array(32).fill(0xab),
  pendingTtftMs: 120n,
  pendingDecodeMs: 777n,
  pendingInputCount: 1n,
  pendingOutputCount: 10n,
})

// The decision itself is the SDK's, pinned against Go by its vectors. These
// pin the adaptation of a PersistedTicket to it: the status, the units, the
// two clocks, and the receipt values a row pinned.
describe('decideTicketAction', () => {
  it('absent box past the ticket expiry → forget', () => {
    expect(decideTicketAction(persisted(), null, BEFORE, NOW_PAST_GRACE)).toBe('forget')
  })

  // The open is submitted unconfirmed and the contract accepts it until
  // expires_at, so a box not there yet may still appear.
  it('absent box before the ticket expiry → wait', () => {
    expect(decideTicketAction(persisted(), null, 1_700_000_000, NOW_PAST_GRACE)).toBe('wait')
  })

  it('STATUS_OPEN past deadline → refundInactive', () => {
    expect(
      decideTicketAction(persisted(), box({ status: STATUS_OPEN }), AFTER, NOW_PAST_GRACE),
    ).toBe('refundInactive')
  })

  it('STATUS_OPEN in window, no local receipt → wait', () => {
    expect(
      decideTicketAction(persisted(), box({ status: STATUS_OPEN }), BEFORE, NOW_PAST_GRACE),
    ).toBe('wait')
  })

  it('STATUS_OPEN in window, local settle-pending, past grace → settle', () => {
    expect(
      decideTicketAction(
        persisted({
          localStatus: 'settle-pending',
          amountCharged: '123',
          receiptDigestB64: base64Encode(new Uint8Array(32).fill(0xaa)),
          ttftMs: '20',
          decodeMs: '50',
          inputTokens: '1',
          outputTokens: '10',
        }),
        box({ status: STATUS_OPEN }),
        BEFORE,
        NOW_PAST_GRACE,
      ),
    ).toBe('settle')
  })

  it('STATUS_OPEN in window, local settle-pending, within grace → wait (settle-pending grace)', () => {
    expect(
      decideTicketAction(
        persisted({
          localStatus: 'settle-pending',
          amountCharged: '123',
          receiptDigestB64: base64Encode(new Uint8Array(32).fill(0xaa)),
          ttftMs: '20',
          decodeMs: '50',
          inputTokens: '1',
          outputTokens: '10',
        }),
        box({ status: STATUS_OPEN }),
        BEFORE,
        NOW_IN_GRACE,
      ),
    ).toBe('wait')
  })

  it('STATUS_OPEN in window, local settle-pending, malformed updatedAt → settle (fails open)', () => {
    expect(
      decideTicketAction(
        persisted({
          localStatus: 'settle-pending',
          updatedAt: 'not-a-date',
          amountCharged: '123',
          receiptDigestB64: base64Encode(new Uint8Array(32).fill(0xaa)),
          ttftMs: '20',
          decodeMs: '50',
          inputTokens: '1',
          outputTokens: '10',
        }),
        box({ status: STATUS_OPEN }),
        BEFORE,
        // Clock is right at the row's nominal transition — grace WOULD apply if
        // updatedAt parsed; the unparseable value fails open so the settle still fires.
        NOW_IN_GRACE,
      ),
    ).toBe('settle')
  })

  it('STATUS_PENDING_SETTLE pendingBy=PAYER past deadline → refundInactive', () => {
    expect(
      decideTicketAction(
        persisted(),
        box({ status: STATUS_PENDING_SETTLE, pendingBy: PENDING_BY_PAYER }),
        AFTER,
        NOW_PAST_GRACE,
      ),
    ).toBe('refundInactive')
  })

  // The payer's own ack already landed: a re-fire would revert and cost a fee,
  // even from a row holding every receipt value, past the grace.
  it('STATUS_PENDING_SETTLE pendingBy=PAYER in window → wait', () => {
    expect(
      decideTicketAction(
        persisted({
          localStatus: 'settle-pending',
          amountCharged: '0',
          receiptDigestB64: base64Encode(new Uint8Array(32)),
          ttftMs: '0',
          decodeMs: '0',
          inputTokens: '0',
          outputTokens: '0',
        }),
        box({ status: STATUS_PENDING_SETTLE, pendingBy: PENDING_BY_PAYER }),
        BEFORE,
        NOW_PAST_GRACE,
      ),
    ).toBe('wait')
  })

  // The listener writes the receipt values and flips the status together; the
  // status is what the decision reads.
  it('maps localStatus, not the presence of receipt values, to the journal status', () => {
    const values = {
      amountCharged: '123',
      receiptDigestB64: base64Encode(new Uint8Array(32).fill(0xaa)),
      ttftMs: '20',
      decodeMs: '50',
      inputTokens: '1',
      outputTokens: '10',
    }
    const open = box({ status: STATUS_OPEN })
    expect(
      decideTicketAction(
        persisted({ ...values, localStatus: 'open' }),
        open,
        BEFORE,
        NOW_PAST_GRACE,
      ),
    ).toBe('wait')
    expect(
      decideTicketAction(
        persisted({ ...values, localStatus: 'settle-pending' }),
        open,
        BEFORE,
        NOW_PAST_GRACE,
      ),
    ).toBe('settle')
  })

  it('STATUS_PENDING_SETTLE pendingBy=OPERATOR, local matches, past grace → settle (payer ack)', () => {
    const digest = new Uint8Array(32).fill(0xab)
    expect(
      decideTicketAction(
        persisted({
          localStatus: 'settle-pending',
          amountCharged: '500',
          receiptDigestB64: base64Encode(digest),
          ttftMs: '120',
          decodeMs: '777',
          inputTokens: '1',
          outputTokens: '10',
        }),
        box({
          status: STATUS_PENDING_SETTLE,
          pendingBy: PENDING_BY_OPERATOR,
          pendingAmount: 500n,
          pendingDigest: digest,
          pendingTtftMs: 120n,
          pendingDecodeMs: 777n,
          pendingInputCount: 1n,
          pendingOutputCount: 10n,
        }),
        BEFORE,
        NOW_PAST_GRACE,
      ),
    ).toBe('settle')
  })

  it('STATUS_PENDING_SETTLE pendingBy=OPERATOR, local matches, within grace → wait (settle-pending grace)', () => {
    const digest = new Uint8Array(32).fill(0xab)
    expect(
      decideTicketAction(
        persisted({
          localStatus: 'settle-pending',
          amountCharged: '500',
          receiptDigestB64: base64Encode(digest),
          ttftMs: '120',
          decodeMs: '777',
          inputTokens: '1',
          outputTokens: '10',
        }),
        box({
          status: STATUS_PENDING_SETTLE,
          pendingBy: PENDING_BY_OPERATOR,
          pendingAmount: 500n,
          pendingDigest: digest,
          pendingTtftMs: 120n,
          pendingDecodeMs: 777n,
          pendingInputCount: 1n,
          pendingOutputCount: 10n,
        }),
        BEFORE,
        NOW_IN_GRACE,
      ),
    ).toBe('wait')
  })

  it('STATUS_PENDING_SETTLE pendingBy=OPERATOR, args mismatch (amount) → wait (would freeze)', () => {
    const digest = new Uint8Array(32).fill(0xab)
    expect(
      decideTicketAction(
        persisted({
          localStatus: 'settle-pending',
          amountCharged: '999', // mismatch
          receiptDigestB64: base64Encode(digest),
          ttftMs: '120',
          decodeMs: '777',
          inputTokens: '1',
          outputTokens: '10',
        }),
        box({
          status: STATUS_PENDING_SETTLE,
          pendingBy: PENDING_BY_OPERATOR,
          pendingAmount: 500n,
          pendingDigest: digest,
          pendingTtftMs: 120n,
          pendingDecodeMs: 777n,
          pendingInputCount: 1n,
          pendingOutputCount: 10n,
        }),
        BEFORE,
        // Past the grace, so the mismatch alone keeps it waiting.
        NOW_PAST_GRACE,
      ),
    ).toBe('wait')
  })

  it('STATUS_PENDING_SETTLE pendingBy=OPERATOR, args mismatch (tokens) → wait (would freeze)', () => {
    const digest = new Uint8Array(32).fill(0xab)
    expect(
      decideTicketAction(
        persisted({
          localStatus: 'settle-pending',
          amountCharged: '500',
          receiptDigestB64: base64Encode(digest),
          ttftMs: '120',
          decodeMs: '777',
          inputTokens: '1',
          outputTokens: '10',
        }),
        box({
          status: STATUS_PENDING_SETTLE,
          pendingBy: PENDING_BY_OPERATOR,
          pendingAmount: 500n,
          pendingDigest: digest,
          pendingTtftMs: 120n,
          pendingDecodeMs: 777n,
          pendingInputCount: 2n, // mismatch — would freeze on re-fire
          pendingOutputCount: 10n,
        }),
        BEFORE,
        NOW_PAST_GRACE,
      ),
    ).toBe('wait')
  })

  it('STATUS_PENDING_SETTLE pendingBy=OPERATOR, claim above the receipt → freeze', () => {
    expect(decideTicketAction(OVERCLAIMED_ROW, OVERCLAIM_BOX, BEFORE, NOW_PAST_GRACE)).toBe(
      'freeze',
    )
  })

  it('STATUS_PENDING_SETTLE pendingBy=OPERATOR, paid claim, no local receipt → wait', () => {
    expect(
      decideTicketAction(
        persisted({ localStatus: 'open' }),
        box({ status: STATUS_PENDING_SETTLE, pendingBy: PENDING_BY_OPERATOR, pendingAmount: 500n }),
        BEFORE,
        NOW_PAST_GRACE,
      ),
    ).toBe('wait')
  })

  it('STATUS_PENDING_SETTLE pendingBy=OPERATOR, $0 claim → acceptZeroClaim', () => {
    expect(
      decideTicketAction(
        persisted({ localStatus: 'open' }),
        box({ status: STATUS_PENDING_SETTLE, pendingBy: PENDING_BY_OPERATOR }),
        BEFORE,
        NOW_PAST_GRACE,
      ),
    ).toBe('acceptZeroClaim')
  })

  // No payer call can change a frozen box, so the row is dropped rather than
  // swept every minute for nothing.
  it('STATUS_FROZEN → forget', () => {
    expect(
      decideTicketAction(persisted(), box({ status: STATUS_FROZEN }), BEFORE, NOW_PAST_GRACE),
    ).toBe('forget')
  })

  // deadline 1_700_000_360; the node's driver gets the lapse fallback first.
  it('an operator claim past the deadline waits out the lapse fallback, then settleLapsed', () => {
    const claim = box({ status: STATUS_PENDING_SETTLE, pendingBy: PENDING_BY_OPERATOR })
    expect(decideTicketAction(persisted(), claim, AFTER, NOW_PAST_GRACE)).toBe('wait')
    expect(decideTicketAction(persisted(), claim, 1_700_000_360 + 601, NOW_PAST_GRACE)).toBe(
      'settleLapsed',
    )
  })

  // A record persisted before the usage-type ABI reads them as None (0).
  it('a legacy row without usage types matches only a claim carrying None', () => {
    const digest = new Uint8Array(32).fill(0xab)
    const row = persisted({
      localStatus: 'settle-pending',
      amountCharged: '500',
      receiptDigestB64: base64Encode(digest),
      ttftMs: '120',
      decodeMs: '777',
      inputTokens: '1',
      outputTokens: '10',
    })
    const claim = (extra: Partial<TicketRecord>) =>
      box({
        status: STATUS_PENDING_SETTLE,
        pendingBy: PENDING_BY_OPERATOR,
        pendingAmount: 500n,
        pendingDigest: digest,
        pendingTtftMs: 120n,
        pendingDecodeMs: 777n,
        pendingInputCount: 1n,
        pendingOutputCount: 10n,
        ...extra,
      })
    expect(decideTicketAction(row, claim({}), BEFORE, NOW_PAST_GRACE)).toBe('settle')
    expect(
      decideTicketAction(row, claim({ pendingOutputUsageType: 1 }), BEFORE, NOW_PAST_GRACE),
    ).toBe('wait')
    expect(
      decideTicketAction(
        { ...row, outputUsageType: '1', auxOutputUsageType: '2', auxOutputCount: '3' },
        claim({
          pendingOutputUsageType: 1,
          pendingAuxOutputUsageType: 2,
          pendingAuxOutputCount: 3n,
        }),
        BEFORE,
        NOW_PAST_GRACE,
      ),
    ).toBe('settle')
  })

  // A row whose pinned values can't be read is not re-fired: a settle needs
  // exactly the values the contract matches.
  it('a settle-pending row with a malformed or missing pinned value → wait', () => {
    const row = persisted({
      localStatus: 'settle-pending',
      amountCharged: '123',
      receiptDigestB64: base64Encode(new Uint8Array(32).fill(0xaa)),
      ttftMs: '20',
      decodeMs: '50',
      inputTokens: '1',
      outputTokens: '10',
    })
    const open = box({ status: STATUS_OPEN })
    expect(decideTicketAction(row, open, BEFORE, NOW_PAST_GRACE)).toBe('settle')
    expect(decideTicketAction({ ...row, amountCharged: 'x' }, open, BEFORE, NOW_PAST_GRACE)).toBe(
      'wait',
    )
    expect(decideTicketAction({ ...row, ttftMs: undefined }, open, BEFORE, NOW_PAST_GRACE)).toBe(
      'wait',
    )
    // A usage type is one byte: neither text nor a value past 255 is one.
    for (const outputUsageType of ['x', '256', '1.5']) {
      expect(decideTicketAction({ ...row, outputUsageType }, open, BEFORE, NOW_PAST_GRACE)).toBe(
        'wait',
      )
    }
    expect(
      decideTicketAction({ ...row, outputUsageType: '255' }, open, BEFORE, NOW_PAST_GRACE),
    ).toBe('settle')
  })

  // Grace gates ONLY the resettle — forget/refund are unaffected even when the
  // row's settle-pending transition is fresh (within grace).
  it('grace does not gate box-absent → forget even with a fresh updatedAt', () => {
    expect(
      decideTicketAction(persisted({ localStatus: 'settle-pending' }), null, BEFORE, NOW_IN_GRACE),
    ).toBe('forget')
  })

  it('grace does not gate past-deadline OPEN → refundInactive even with a fresh updatedAt', () => {
    expect(
      decideTicketAction(
        persisted({ localStatus: 'settle-pending' }),
        box({ status: STATUS_OPEN }),
        AFTER,
        NOW_IN_GRACE,
      ),
    ).toBe('refundInactive')
  })
})

describe('startTicketReconciler (effect routing)', () => {
  // Silence the reconciler's debug logging in this test surface.
  const silentLogger = {
    warn: vi.fn(),
    debug: vi.fn(),
  }

  beforeEach(() => {
    silentLogger.warn.mockClear()
    silentLogger.debug.mockClear()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('absent box → calls deleteTicket and does NOT refund/settle', async () => {
    const deleteTicket = vi.fn(async () => {})
    const refund = vi.fn<typeof composeRefundInactive>(async () => ({
      txid: 'R',
      feeMicroalgos: 5000,
    }))
    const settle = vi.fn<typeof composeSettle>(async () => ({ txid: 'S', feeMicroalgos: 5000 }))
    const stop = startTicketReconciler({
      loadNonTerminalTickets: async () => [persisted()],
      readTicketBox: async () => null,
      getChainTimeSeconds: async () => BEFORE,
      deleteTicket,
      composeRefundInactive: refund,
      composeSettle: settle,
      getSessionTxContext: () => ({
        payerAddress: PAYER_ADDRESS,
        signer: { kind: 'noop' } as unknown as Parameters<
          typeof import('../algorand/signer.ts').makeAccountTransactionSigner
        >[0],
      }),
      intervalMs: 60_000,
      logger: silentLogger,
    })
    // Allow the startup-sweep microtask chain to settle.
    await new Promise((r) => setTimeout(r, 0))
    stop()
    expect(deleteTicket).toHaveBeenCalledWith(expect.any(String))
    expect(refund).not.toHaveBeenCalled()
    expect(settle).not.toHaveBeenCalled()
  })

  it('OPEN past deadline → calls composeRefundInactive', async () => {
    const refund = vi.fn<typeof composeRefundInactive>(async () => ({
      txid: 'R',
      feeMicroalgos: 5000,
    }))
    const settle = vi.fn<typeof composeSettle>(async () => ({ txid: 'S', feeMicroalgos: 5000 }))
    const stop = startTicketReconciler({
      loadNonTerminalTickets: async () => [persisted()],
      readTicketBox: async () => box({ status: STATUS_OPEN }),
      getChainTimeSeconds: async () => AFTER,
      deleteTicket: async () => {},
      composeRefundInactive: refund,
      composeSettle: settle,
      getSessionTxContext: () => ({
        payerAddress: PAYER_ADDRESS,
        signer: { kind: 'noop' } as unknown as Parameters<
          typeof import('../algorand/signer.ts').makeAccountTransactionSigner
        >[0],
      }),
      intervalMs: 60_000,
      logger: silentLogger,
    })
    await new Promise((r) => setTimeout(r, 0))
    stop()
    expect(refund).toHaveBeenCalledTimes(1)
    const arg = refund.mock.calls[0][0]
    expect(arg.payerAddress).toBe(PAYER_ADDRESS)
    expect(arg.ticketIdRaw).toBeInstanceOf(Uint8Array)
    expect(arg.ticketIdRaw.length).toBe(16)
    expect(settle).not.toHaveBeenCalled()
  })

  it('OPEN with local settle-pending → re-fires composeSettle with pinned args', async () => {
    const digest = new Uint8Array(32).fill(0xaa)
    const refund = vi.fn<typeof composeRefundInactive>(async () => ({
      txid: 'R',
      feeMicroalgos: 5000,
    }))
    const settle = vi.fn<typeof composeSettle>(async () => ({ txid: 'S', feeMicroalgos: 5000 }))
    const OPERATOR_PAYMENT_ADDR = 'OPERATOR_PAYMENT_ADDR'
    const stop = startTicketReconciler({
      loadNonTerminalTickets: async () => [
        persisted({
          localStatus: 'settle-pending',
          amountCharged: '777',
          receiptDigestB64: base64Encode(digest),
          ttftMs: '12',
          decodeMs: '99',
          inputTokens: '1',
          outputTokens: '10',
        }),
      ],
      readTicketBox: async () => box({ status: STATUS_OPEN }),
      getChainTimeSeconds: async () => BEFORE,
      deleteTicket: async () => {},
      composeRefundInactive: refund,
      composeSettle: settle,
      getOperatorPaymentAddr: async () => OPERATOR_PAYMENT_ADDR,
      getSessionTxContext: () => ({
        payerAddress: PAYER_ADDRESS,
        signer: { kind: 'noop' } as unknown as Parameters<
          typeof import('../algorand/signer.ts').makeAccountTransactionSigner
        >[0],
      }),
      intervalMs: 60_000,
      logger: silentLogger,
    })
    await new Promise((r) => setTimeout(r, 0))
    stop()
    expect(settle).toHaveBeenCalledTimes(1)
    const arg = settle.mock.calls[0][0]
    expect(arg.amountCharged).toBe(777n)
    expect(arg.ttftMs).toBe(12n)
    expect(arg.decodeMs).toBe(99n)
    expect(arg.inputTokens).toBe(1n)
    expect(arg.outputTokens).toBe(10n)
    expect(arg.payerAddress).toBe(PAYER_ADDRESS)
    expect(arg.operatorPaymentAddr).toBe(OPERATOR_PAYMENT_ADDR)
    expect(arg.receiptDigest).toEqual(base64Decode(base64Encode(digest)))
    expect(refund).not.toHaveBeenCalled()
  })

  describe('the other actions', () => {
    const run = async (row: PersistedTicket, record: TicketRecord | null, chainTime: number) => {
      const deleteTicket = vi.fn(async () => {})
      const refund = vi.fn<typeof composeRefundInactive>(async () => ({
        txid: 'R',
        feeMicroalgos: 5000,
      }))
      const settle = vi.fn<typeof composeSettle>(async () => ({ txid: 'S', feeMicroalgos: 5000 }))
      const stop = startTicketReconciler({
        loadNonTerminalTickets: async () => [row],
        readTicketBox: async () => record,
        getChainTimeSeconds: async () => chainTime,
        deleteTicket,
        composeRefundInactive: refund,
        composeSettle: settle,
        getOperatorPaymentAddr: async () => 'OP',
        waitForSettleConfirmation: async () => {},
        onBalanceMaybeChanged: () => {},
        getSessionTxContext: () => ({
          payerAddress: PAYER_ADDRESS,
          signer: { kind: 'noop' } as unknown as Parameters<
            typeof import('../algorand/signer.ts').makeAccountTransactionSigner
          >[0],
        }),
        intervalMs: 60_000,
        logger: silentLogger,
      })
      await new Promise((r) => setTimeout(r, 0))
      stop()
      return { deleteTicket, refund, settle }
    }

    it('a frozen box deletes the row and submits nothing', async () => {
      const calls = await run(persisted(), box({ status: STATUS_FROZEN }), BEFORE)
      expect(calls.deleteTicket).toHaveBeenCalledTimes(1)
      expect(calls.refund).not.toHaveBeenCalled()
      expect(calls.settle).not.toHaveBeenCalled()
    })

    it('a missing box before the ticket expiry keeps the row', async () => {
      const calls = await run(persisted(), null, 1_700_000_000)
      expect(calls.deleteTicket).not.toHaveBeenCalled()
    })

    it('settleLapsed submits nothing and keeps the row', async () => {
      const claim = box({ status: STATUS_PENDING_SETTLE, pendingBy: PENDING_BY_OPERATOR })
      const calls = await run(persisted(), claim, 1_700_000_360 + 601)
      expect(calls.deleteTicket).not.toHaveBeenCalled()
      expect(calls.refund).not.toHaveBeenCalled()
      expect(calls.settle).not.toHaveBeenCalled()
    })

    it('acceptZeroClaim submits nothing and keeps the row', async () => {
      const claim = box({ status: STATUS_PENDING_SETTLE, pendingBy: PENDING_BY_OPERATOR })
      const calls = await run(persisted({ localStatus: 'open' }), claim, BEFORE)
      expect(calls.deleteTicket).not.toHaveBeenCalled()
      expect(calls.refund).not.toHaveBeenCalled()
      expect(calls.settle).not.toHaveBeenCalled()
    })

    // A freeze needs the escrow's resolveFrozen, which only the SDK's
    // reconciler checks, so this one leaves the claim alone.
    it('freeze submits nothing and keeps the row', async () => {
      const calls = await run(OVERCLAIMED_ROW, OVERCLAIM_BOX, BEFORE)
      expect(silentLogger.warn).toHaveBeenCalledWith(
        '[zs/reconciler] operator claim exceeds the receipt; not freezing',
        { ticketId: OVERCLAIMED_ROW.ticketId },
      )
      expect(calls.deleteTicket).not.toHaveBeenCalled()
      expect(calls.refund).not.toHaveBeenCalled()
      expect(calls.settle).not.toHaveBeenCalled()
    })

    // deadline 1_700_000_360. Read at D-25s the chain allows a settle (the
    // cut-off is D-15s); the box read then takes 20s, and by the time the row
    // is decided the chain has moved past the cut-off.
    it('decides each row on the chain clock advanced by the time since it was read', async () => {
      let wall = ROW_UPDATED_MS + 86_400_000
      const now = vi.spyOn(Date, 'now').mockImplementation(() => wall)
      try {
        const row = persisted({
          localStatus: 'settle-pending',
          amountCharged: '777',
          receiptDigestB64: base64Encode(new Uint8Array(32).fill(0xaa)),
          ttftMs: '12',
          decodeMs: '99',
          inputTokens: '1',
          outputTokens: '10',
        })
        const settleWith = async (readMs: number) => {
          const settle = vi.fn<typeof composeSettle>(async () => ({
            txid: 'S',
            feeMicroalgos: 5000,
          }))
          const stop = startTicketReconciler({
            loadNonTerminalTickets: async () => [row],
            readTicketBox: async () => {
              wall += readMs
              return box({ status: STATUS_OPEN })
            },
            getChainTimeSeconds: async () => 1_700_000_335,
            deleteTicket: async () => {},
            composeRefundInactive: async () => ({ txid: 'R', feeMicroalgos: 5000 }),
            composeSettle: settle,
            getOperatorPaymentAddr: async () => 'OP',
            waitForSettleConfirmation: async () => {},
            onBalanceMaybeChanged: () => {},
            getSessionTxContext: () => ({
              payerAddress: PAYER_ADDRESS,
              signer: { kind: 'noop' } as unknown as Parameters<
                typeof import('../algorand/signer.ts').makeAccountTransactionSigner
              >[0],
            }),
            intervalMs: 60_000,
            logger: silentLogger,
          })
          await new Promise((r) => setTimeout(r, 0))
          stop()
          return settle.mock.calls.length
        }
        expect(await settleWith(0)).toBe(1)
        // 1s of wall time is 1s of chain time, still inside the window. Read
        // as anything larger it would skip past the deadline.
        expect(await settleWith(1_000)).toBe(1)
        expect(await settleWith(20_000)).toBe(0)
      } finally {
        now.mockRestore()
      }
    })

    it('a re-fired settle sends the pinned usage types', async () => {
      const row = persisted({
        localStatus: 'settle-pending',
        amountCharged: '777',
        receiptDigestB64: base64Encode(new Uint8Array(32).fill(0xaa)),
        ttftMs: '12',
        decodeMs: '99',
        inputTokens: '1',
        outputTokens: '10',
        outputUsageType: '2',
        auxOutputUsageType: '3',
        auxOutputCount: '4',
      })
      const calls = await run(row, box({ status: STATUS_OPEN }), BEFORE)
      expect(calls.settle).toHaveBeenCalledTimes(1)
      const arg = calls.settle.mock.calls[0][0]
      expect([arg.outputUsageType, arg.auxOutputUsageType, arg.auxOutputCount]).toEqual([
        2n,
        3n,
        4n,
      ])
      expect(arg.maxPrice).toBe(4500n)
    })
  })

  // Balance-refresh on reconciler recovery: a refund / re-settle disburses
  // USDC back to the payer, so the reconciler-recovered path must refresh the
  // sidebar balance once the disbursement confirms, as a live turn's settle
  // does. Confirmation is gated first so the
  // refresh reads the post-disbursement figure, not the pre-disbursement one.
  describe('balance refresh on confirmed disbursement', () => {
    const session = () => ({
      payerAddress: PAYER_ADDRESS,
      signer: { kind: 'noop' } as unknown as Parameters<
        typeof import('../algorand/signer.ts').makeAccountTransactionSigner
      >[0],
    })

    it('re-settle: waits for the settle txid to confirm, then refreshes the balance', async () => {
      const digest = new Uint8Array(32).fill(0xaa)
      const settle = vi.fn<typeof composeSettle>(async () => ({ txid: 'S', feeMicroalgos: 5000 }))
      const awaitConfirmation = vi.fn(async () => {})
      const onBalanceMaybeChanged = vi.fn()
      const stop = startTicketReconciler({
        loadNonTerminalTickets: async () => [
          persisted({
            localStatus: 'settle-pending',
            amountCharged: '777',
            receiptDigestB64: base64Encode(digest),
            ttftMs: '12',
            decodeMs: '99',
            inputTokens: '1',
            outputTokens: '10',
          }),
        ],
        readTicketBox: async () => box({ status: STATUS_OPEN }),
        getChainTimeSeconds: async () => BEFORE,
        deleteTicket: async () => {},
        composeRefundInactive: async () => ({ txid: 'R', feeMicroalgos: 5000 }),
        composeSettle: settle,
        getOperatorPaymentAddr: async () => 'OP',
        waitForSettleConfirmation: awaitConfirmation,
        onBalanceMaybeChanged,
        getSessionTxContext: session,
        intervalMs: 60_000,
        logger: silentLogger,
      })
      // Two macrotask yields: the first drains the sweep's awaited submit, the
      // second drains the detached confirm→refresh chain (fire-and-forget).
      await new Promise((r) => setTimeout(r, 0))
      await new Promise((r) => setTimeout(r, 0))
      stop()
      expect(settle).toHaveBeenCalledTimes(1)
      expect(awaitConfirmation).toHaveBeenCalledWith('S')
      expect(onBalanceMaybeChanged).toHaveBeenCalledTimes(1)
    })

    it('refund: waits for the refund txid to confirm, then refreshes the balance', async () => {
      const refund = vi.fn<typeof composeRefundInactive>(async () => ({
        txid: 'R',
        feeMicroalgos: 5000,
      }))
      const awaitConfirmation = vi.fn(async () => {})
      const onBalanceMaybeChanged = vi.fn()
      const stop = startTicketReconciler({
        loadNonTerminalTickets: async () => [persisted()],
        readTicketBox: async () => box({ status: STATUS_OPEN }),
        getChainTimeSeconds: async () => AFTER, // past deadline → refund
        deleteTicket: async () => {},
        composeRefundInactive: refund,
        composeSettle: async () => ({ txid: 'S', feeMicroalgos: 5000 }),
        waitForSettleConfirmation: awaitConfirmation,
        onBalanceMaybeChanged,
        getSessionTxContext: session,
        intervalMs: 60_000,
        logger: silentLogger,
      })
      await new Promise((r) => setTimeout(r, 0))
      await new Promise((r) => setTimeout(r, 0))
      stop()
      expect(refund).toHaveBeenCalledTimes(1)
      expect(awaitConfirmation).toHaveBeenCalledWith('R')
      expect(onBalanceMaybeChanged).toHaveBeenCalledTimes(1)
    })

    it('confirmation failure: skips the balance refresh and warns (no refresh on an unconfirmed disbursement)', async () => {
      const awaitConfirmation = vi.fn(async () => {
        throw new Error('rounds exhausted')
      })
      const onBalanceMaybeChanged = vi.fn()
      const stop = startTicketReconciler({
        loadNonTerminalTickets: async () => [persisted()],
        readTicketBox: async () => box({ status: STATUS_OPEN }),
        getChainTimeSeconds: async () => AFTER,
        deleteTicket: async () => {},
        composeRefundInactive: async () => ({ txid: 'R', feeMicroalgos: 5000 }),
        composeSettle: async () => ({ txid: 'S', feeMicroalgos: 5000 }),
        waitForSettleConfirmation: awaitConfirmation,
        onBalanceMaybeChanged,
        getSessionTxContext: session,
        intervalMs: 60_000,
        logger: silentLogger,
      })
      await new Promise((r) => setTimeout(r, 0))
      await new Promise((r) => setTimeout(r, 0))
      stop()
      expect(awaitConfirmation).toHaveBeenCalledTimes(1)
      expect(onBalanceMaybeChanged).not.toHaveBeenCalled()
      expect(silentLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('confirmation wait failed'),
        expect.objectContaining({ txid: 'R' }),
      )
    })

    // With NO injected `onBalanceMaybeChanged`, the reconciler falls back to
    // the real `requestBalanceRefresh`, which routes through the open-window
    // guard backed by the shared store. This proves the reconciler-recovered
    // refresh is suppressed while another turn's window is still open and
    // fires only once everything has closed — consistent with the live path.
    describe('default refresh routes through the open-window guard', () => {
      afterEach(() => {
        store.dispatch(sessionCleared())
        setActiveQueryClient(null)
      })

      const mockQueryClient = () => {
        const invalidateQueries = vi.fn()
        setActiveQueryClient({ invalidateQueries } as unknown as QueryClient)
        return invalidateQueries
      }

      const openWindow = (ticketId: string) => store.dispatch(settlementWindowOpened({ ticketId }))

      const startRefundReconciler = () =>
        startTicketReconciler({
          loadNonTerminalTickets: async () => [persisted()],
          readTicketBox: async () => box({ status: STATUS_OPEN }),
          getChainTimeSeconds: async () => AFTER, // past deadline → refund
          deleteTicket: async () => {},
          composeRefundInactive: async () => ({ txid: 'R', feeMicroalgos: 5000 }),
          composeSettle: async () => ({ txid: 'S', feeMicroalgos: 5000 }),
          waitForSettleConfirmation: async () => {},
          // onBalanceMaybeChanged intentionally omitted → real default.
          getSessionTxContext: session,
          intervalMs: 60_000,
          logger: silentLogger,
        })

      it('no-ops while another settlement window is still open', async () => {
        const invalidate = mockQueryClient()
        openWindow('still-open')
        const stop = startRefundReconciler()
        await new Promise((r) => setTimeout(r, 0))
        await new Promise((r) => setTimeout(r, 0))
        stop()
        expect(invalidate).not.toHaveBeenCalled()
      })

      it('fires once when no settlement windows are open', async () => {
        const invalidate = mockQueryClient()
        const stop = startRefundReconciler()
        await new Promise((r) => setTimeout(r, 0))
        await new Promise((r) => setTimeout(r, 0))
        stop()
        expect(invalidate).toHaveBeenCalledTimes(1)
        expect(invalidate).toHaveBeenCalledWith({ queryKey: ['balance'] })
      })
    })
  })

  it('locked session → bails before reading tickets', async () => {
    const loadFn = vi.fn(async () => [])
    const stop = startTicketReconciler({
      loadNonTerminalTickets: loadFn,
      readTicketBox: async () => null,
      getChainTimeSeconds: async () => BEFORE,
      deleteTicket: async () => {},
      composeRefundInactive: async () => ({ txid: 'R', feeMicroalgos: 5000 }),
      composeSettle: async () => ({ txid: 'S', feeMicroalgos: 5000 }),
      getSessionTxContext: () => null,
      intervalMs: 60_000,
      logger: silentLogger,
    })
    await new Promise((r) => setTimeout(r, 0))
    stop()
    expect(loadFn).not.toHaveBeenCalled()
  })

  it('payer mismatch on a row → skipped (no refund/settle)', async () => {
    const refund = vi.fn<typeof composeRefundInactive>(async () => ({
      txid: 'R',
      feeMicroalgos: 5000,
    }))
    const settle = vi.fn<typeof composeSettle>(async () => ({ txid: 'S', feeMicroalgos: 5000 }))
    const stop = startTicketReconciler({
      loadNonTerminalTickets: async () => [persisted({ payer: 'SOMEONE_ELSE' })],
      readTicketBox: async () => box({ status: STATUS_OPEN }),
      getChainTimeSeconds: async () => AFTER,
      deleteTicket: async () => {},
      composeRefundInactive: refund,
      composeSettle: settle,
      getSessionTxContext: () => ({
        payerAddress: PAYER_ADDRESS,
        signer: { kind: 'noop' } as unknown as Parameters<
          typeof import('../algorand/signer.ts').makeAccountTransactionSigner
        >[0],
      }),
      intervalMs: 60_000,
      logger: silentLogger,
    })
    await new Promise((r) => setTimeout(r, 0))
    stop()
    expect(refund).not.toHaveBeenCalled()
    expect(settle).not.toHaveBeenCalled()
  })
})
