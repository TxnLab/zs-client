import algosdk, { type TransactionSigner } from 'algosdk'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const PAYER_ADDRESS = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY5HFKQ'
const ESCROW_APP_ID = 1234n
const USDC_ASSET_ID = 749134291n
// 32 bytes of 0x01 → a deterministic, valid 58-char Algorand address
// distinct from PAYER_ADDRESS. Used as the synthetic treasury value in
// the escrow globals mock.
const TREASURY_ADDRESS = algosdk.encodeAddress(new Uint8Array(32).fill(1))
// mbrForTicket() — ticket box MBR (no inner-fee pre-fund anymore under
// the consensus-verified-operator design). Test fixture; the live
// testnet value is read via simulate.
const TICKET_MBR = 67500n
const MIN_FEE = 1000
// Settle() token arg fixtures: separate input/output uint64s.
const FIXTURE_INPUT_TOKENS = 100n
const FIXTURE_OUTPUT_TOKENS = 200n
// v2 usage-type discriminators (settle ABI args [8]/[9]/[10]). Tokens=1 is a
// plain text settle; the aux slot (images on a text+image tool turn) is None=0
// here.
const FIXTURE_OUTPUT_USAGE_TYPE = 1n
const FIXTURE_AUX_OUTPUT_USAGE_TYPE = 0n
const FIXTURE_AUX_OUTPUT_COUNT = 0n

const SUGGESTED_PARAMS = {
  fee: 0,
  flatFee: false,
  firstValid: 1000,
  lastValid: 2000,
  genesisID: 'testnet-v1.0',
  genesisHash: new Uint8Array(32),
  minFee: MIN_FEE,
}

// Stub TransactionSigner: returns msgpack-encoded SignedTransaction bytes
// with a 64-zero-byte signature attached. Structurally a sig, not a
// cryptographic one.
const stubSigner: TransactionSigner = async (group, indexes) =>
  indexes.map((i) => group[i].attachSignature(group[i].sender, new Uint8Array(64)))

interface SettleCapture {
  args: Record<string, unknown>
  sender: string
  signer: TransactionSigner | undefined
  staticFeeMicroAlgo: bigint | undefined
  populateAppCallResources: boolean | undefined
  accountReferences: string[] | undefined
  assetReferences: bigint[] | undefined
}

let lastSettleCall: SettleCapture | null = null
let settleSendCalls = 0
let settleTxId = 'D'.repeat(52)
let settleFeeMicroalgos = 5000
let lastRefundInactiveCall: SettleCapture | null = null
let refundInactiveSendCalls = 0
let refundInactiveTxId = 'R'.repeat(52)
let refundInactiveFeeMicroalgos = 5000
let mbrForTicketCalls = 0
let mbrForTicketReturn: bigint = TICKET_MBR
let mbrForTicketError: Error | null = null
// The `sender` the readonly simulate ran as — must be the escrow app account
// (simulateSender), never a caller-supplied address, so a 0-ALGO payer can't
// break the fee-bearing simulate. Pins the regression fix.
let lastMbrForTicketSender: string | undefined
let globalGetAllCalls = 0

// ---------------------------------------------------------------------
// Prepaid-pool method captures (depositMbr / withdrawMbr / closeDeposit /
// payerDeposit). Mirror the SettleCapture shape but only carry what the
// pool composers actually pass.
interface DepositCapture {
  args: Record<string, unknown>
  sender: string
  signerPresent: boolean
  onComplete: number | undefined
  staticFeeMicroAlgo: bigint | undefined
}
let lastDepositMbrCall: DepositCapture | null = null
let lastWithdrawMbrCall: DepositCapture | null = null
let lastCloseDepositCall: DepositCapture | null = null
const DEPOSIT_MBR_TXID = 'P'.repeat(52)
const WITHDRAW_MBR_TXID = 'W'.repeat(52)
const CLOSE_DEPOSIT_TXID = 'C'.repeat(52)
// payerDeposit() readonly return: [algoBalance, openTickets]. Defaults to the
// not-opted-in zero tuple the contract reports for a payer with no pool.
let payerDepositReturn: readonly [bigint, bigint] = [0n, 0n]
let payerDepositCalls = 0
// As with mbrForTicket: the simulate sender must be the escrow app account.
let lastPayerDepositSender: string | undefined
// freeTicketAllowance readonly controls. `present` toggles the stale-bindings
// path (method missing from the generated client); `return`/`error` drive the
// success and deployed-app-without-method / transient-algod paths.
let freeTicketAllowancePresent = true
let freeTicketAllowanceReturn: unknown = [17n, 1784755483n, 20n]
let freeTicketAllowanceError: Error | null = null
let lastFreeTicketAllowanceArgs: readonly unknown[] | undefined
let lastFreeTicketAllowanceSender: string | undefined
let lastFreeTicketAllowanceAccountRefs: string[] | undefined
type EscrowGlobalsReturn = {
  treasury?: string
  usdcAssetId?: bigint
}
let escrowGlobalsReturn: EscrowGlobalsReturn = {
  treasury: TREASURY_ADDRESS,
  usdcAssetId: USDC_ASSET_ID,
}

vi.mock('@txnlab/zerosignal/escrow-client', () => {
  return {
    ZeroSignalEscrowClient: class MockZeroSignalEscrowClient {
      constructor(_params: unknown) {}
      readonly send = {
        settle: async (params: {
          args: Record<string, unknown>
          sender: string
          signer?: TransactionSigner
          staticFee?: { microAlgos?: bigint; microAlgo?: bigint }
          populateAppCallResources?: boolean
          accountReferences?: string[]
          assetReferences?: bigint[]
          onComplete?: number
        }) => {
          settleSendCalls++
          lastSettleCall = {
            args: params.args,
            sender: params.sender,
            signer: params.signer,
            staticFeeMicroAlgo: params.staticFee?.microAlgos ?? params.staticFee?.microAlgo,
            populateAppCallResources: params.populateAppCallResources,
            accountReferences: params.accountReferences,
            assetReferences: params.assetReferences,
          }
          // Build a synthetic transaction so composeSettle can read .fee. A
          // real flat-fee txn confirms carrying exactly the staticFee it was
          // built with, so echo it back rather than pinning a constant.
          const txn = algosdk.makePaymentTxnWithSuggestedParamsFromObject({
            sender: params.sender,
            receiver: params.sender,
            amount: 0,
            suggestedParams: { ...SUGGESTED_PARAMS },
          })
          ;(txn as unknown as { fee: bigint }).fee =
            params.staticFee?.microAlgos ??
            params.staticFee?.microAlgo ??
            BigInt(settleFeeMicroalgos)
          return {
            txIds: [settleTxId],
            transaction: txn,
            confirmation: { confirmedRound: 1n },
          }
        },
        refundInactive: async (params: {
          args: Record<string, unknown>
          sender: string
          signer?: TransactionSigner
          staticFee?: { microAlgos?: bigint; microAlgo?: bigint }
          populateAppCallResources?: boolean
          accountReferences?: string[]
          assetReferences?: bigint[]
          onComplete?: number
        }) => {
          refundInactiveSendCalls++
          lastRefundInactiveCall = {
            args: params.args,
            sender: params.sender,
            signer: params.signer,
            staticFeeMicroAlgo: params.staticFee?.microAlgos ?? params.staticFee?.microAlgo,
            populateAppCallResources: params.populateAppCallResources,
            accountReferences: params.accountReferences,
            assetReferences: params.assetReferences,
          }
          const txn = algosdk.makePaymentTxnWithSuggestedParamsFromObject({
            sender: params.sender,
            receiver: params.sender,
            amount: 0,
            suggestedParams: { ...SUGGESTED_PARAMS },
          })
          ;(txn as unknown as { fee: bigint }).fee = BigInt(refundInactiveFeeMicroalgos)
          return {
            txIds: [refundInactiveTxId],
            transaction: txn,
            confirmation: { confirmedRound: 1n },
          }
        },
        depositMbr: async (params: {
          args: Record<string, unknown>
          sender: string
          signer?: TransactionSigner
          staticFee?: { microAlgos?: bigint; microAlgo?: bigint }
          onComplete?: number
        }) => {
          lastDepositMbrCall = {
            args: params.args,
            sender: params.sender,
            signerPresent: params.signer !== undefined,
            onComplete: params.onComplete,
            staticFeeMicroAlgo: params.staticFee?.microAlgos ?? params.staticFee?.microAlgo,
          }
          // depositMbr is a 2-tx group [payment, AppCall]; the AppCall (last)
          // is the txid composeDepositMbr returns.
          return { txIds: [DEPOSIT_MBR_TXID + '_pay', DEPOSIT_MBR_TXID] }
        },
        withdrawMbr: async (params: {
          args: Record<string, unknown>
          sender: string
          signer?: TransactionSigner
          staticFee?: { microAlgos?: bigint; microAlgo?: bigint }
          onComplete?: number
        }) => {
          lastWithdrawMbrCall = {
            args: params.args,
            sender: params.sender,
            signerPresent: params.signer !== undefined,
            onComplete: params.onComplete,
            staticFeeMicroAlgo: params.staticFee?.microAlgos ?? params.staticFee?.microAlgo,
          }
          return { txIds: [WITHDRAW_MBR_TXID] }
        },
        closeOut: {
          closeDeposit: async (params: {
            args: unknown
            sender: string
            signer?: TransactionSigner
            staticFee?: { microAlgos?: bigint; microAlgo?: bigint }
            onComplete?: number
          }) => {
            lastCloseDepositCall = {
              args: (params.args ?? {}) as Record<string, unknown>,
              sender: params.sender,
              signerPresent: params.signer !== undefined,
              onComplete: params.onComplete,
              staticFeeMicroAlgo: params.staticFee?.microAlgos ?? params.staticFee?.microAlgo,
            }
            return { txIds: [CLOSE_DEPOSIT_TXID] }
          },
        },
      }
      mbrForTicket = async (params: { sender: string }) => {
        mbrForTicketCalls++
        lastMbrForTicketSender = params.sender
        if (mbrForTicketError) throw mbrForTicketError
        return mbrForTicketReturn
      }
      payerDeposit = async (params: { sender: string }) => {
        payerDepositCalls++
        lastPayerDepositSender = params.sender
        return payerDepositReturn
      }
      // Omitted entirely when `!freeTicketAllowancePresent` so the resolver's
      // stale-bindings `typeof … !== 'function'` guard fires.
      freeTicketAllowance = freeTicketAllowancePresent
        ? async (params: {
            args: readonly unknown[]
            sender: string
            accountReferences?: string[]
          }) => {
            lastFreeTicketAllowanceArgs = params.args
            lastFreeTicketAllowanceSender = params.sender
            lastFreeTicketAllowanceAccountRefs = params.accountReferences
            if (freeTicketAllowanceError) throw freeTicketAllowanceError
            return freeTicketAllowanceReturn
          }
        : undefined
      readonly state = {
        global: {
          getAll: async () => {
            globalGetAllCalls++
            return { ...escrowGlobalsReturn }
          },
        },
      }
    },
  }
})

// Mock algod.ts so getAlgorandClient returns a stub providing
// getSuggestedParams. The raw algod client is unused by the paths tested here.
vi.mock('./algod.ts', () => {
  return {
    getAlgorandClient: () => ({
      getSuggestedParams: async () => ({ ...SUGGESTED_PARAMS }),
      // The payer signer comes from the runtime mapping.
      account: {
        getSigner: () => stubSigner,
      },
      // composeDepositMbr builds the payment leg via createTransaction.payment.
      // Return a real Payment txn so its shape (receiver/amount/fee) can be
      // asserted when it rides into send.depositMbr's args.payment.
      createTransaction: {
        payment: async (params: {
          sender: string
          receiver: string
          amount: { microAlgos?: bigint; microAlgo?: bigint }
          staticFee?: { microAlgos?: bigint; microAlgo?: bigint }
        }) => {
          const amount = params.amount.microAlgos ?? params.amount.microAlgo ?? 0n
          const fee = params.staticFee?.microAlgos ?? params.staticFee?.microAlgo ?? 0n
          const txn = algosdk.makePaymentTxnWithSuggestedParamsFromObject({
            sender: params.sender,
            receiver: params.receiver,
            amount,
            suggestedParams: { ...SUGGESTED_PARAMS, fee: Number(fee), flatFee: true },
          })
          return txn
        },
      },
    }),
    getAlgodClient: () => ({}),
  }
})

beforeEach(() => {
  vi.stubEnv('VITE_ZS_ESCROW_APP_ID', ESCROW_APP_ID.toString())
  lastSettleCall = null
  settleSendCalls = 0
  settleTxId = 'D'.repeat(52)
  settleFeeMicroalgos = 5 * MIN_FEE
  lastRefundInactiveCall = null
  refundInactiveSendCalls = 0
  refundInactiveTxId = 'R'.repeat(52)
  refundInactiveFeeMicroalgos = 5 * MIN_FEE
  mbrForTicketCalls = 0
  mbrForTicketReturn = TICKET_MBR
  mbrForTicketError = null
  lastMbrForTicketSender = undefined
  globalGetAllCalls = 0
  lastDepositMbrCall = null
  lastWithdrawMbrCall = null
  lastCloseDepositCall = null
  payerDepositReturn = [0n, 0n]
  payerDepositCalls = 0
  lastPayerDepositSender = undefined
  freeTicketAllowancePresent = true
  freeTicketAllowanceReturn = [17n, 1784755483n, 20n]
  freeTicketAllowanceError = null
  lastFreeTicketAllowanceArgs = undefined
  lastFreeTicketAllowanceSender = undefined
  lastFreeTicketAllowanceAccountRefs = undefined
  escrowGlobalsReturn = {
    treasury: TREASURY_ADDRESS,
    usdcAssetId: USDC_ASSET_ID,
  }
})

afterEach(async () => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  const { __resetTicketMbrCacheForTests, __resetEscrowGlobalsCacheForTests } =
    await import('./escrow.ts')
  __resetTicketMbrCacheForTests()
  __resetEscrowGlobalsCacheForTests()
  // escrow.ts now resolves the app id through the shared, process-lifetime
  // caching helper in ./escrow-app-id.ts. Clear it between cases so the
  // "throws when VITE_ZS_ESCROW_APP_ID is unset" test observes a fresh
  // env read rather than a value cached by an earlier compose call.
  const { __resetEscrowAppIdCacheForTests } = await import('./escrow-app-id.ts')
  __resetEscrowAppIdCacheForTests()
})

// The deposit-sizing helper: the box MBR a ticket draws from the prepaid pool.
describe('resolveTicketMbr', () => {
  it('caches the simulate result across calls', async () => {
    const { resolveTicketMbr } = await import('./escrow.ts')
    await resolveTicketMbr()
    await resolveTicketMbr()
    expect(mbrForTicketCalls).toBe(1)
  })

  it('simulates as the escrow app account, not a caller-supplied address', async () => {
    // The fee-bearing simulate must run from a funded sender; the payer's own
    // session account can be 0-ALGO (overspend). The app account is funded by
    // the pool it custodies and is the fixed sender for every readonly read.
    const { resolveTicketMbr } = await import('./escrow.ts')
    await resolveTicketMbr()
    expect(lastMbrForTicketSender).toBe(algosdk.getApplicationAddress(ESCROW_APP_ID).toString())
  })

  it('surfaces eval-level failures from the readonly call', async () => {
    const { resolveTicketMbr } = await import('./escrow.ts')
    mbrForTicketError = new Error('logic eval error: assert failed')
    await expect(resolveTicketMbr()).rejects.toThrow(
      /simulate mbrForTicket failed.*logic eval error/,
    )
  })

  it('throws when mbrForTicket returns 0 (contract misconfigured)', async () => {
    const { resolveTicketMbr } = await import('./escrow.ts')
    mbrForTicketReturn = 0n
    await expect(resolveTicketMbr()).rejects.toThrow(/returned 0/)
  })
})

// ---------------------------------------------------------------------
// Prepaid ticket-MBR pool composers + readonly. open() no longer carries a
// per-turn feePayment leg; the box MBR is drawn from a per-payer pool the
// payer pre-funds via depositMbr (opting into the app on the first call).
describe('composeDepositMbr', () => {
  const APP_ADDRESS = algosdk.getApplicationAddress(ESCROW_APP_ID).toString()

  it('uses OptIn on the first deposit and shapes the payment leg (receiver=app, fee=0)', async () => {
    const { composeDepositMbr } = await import('./escrow.ts')
    const txid = await composeDepositMbr(PAYER_ADDRESS, 250_000n, /* optIn */ true, stubSigner)
    expect(txid).toBe('P'.repeat(52))
    expect(lastDepositMbrCall).not.toBeNull()
    // First deposit opts the payer into the app (allocates local state).
    expect(lastDepositMbrCall!.onComplete).toBe(algosdk.OnApplicationComplete.OptInOC)
    // 2 outer (payment + AppCall) pooled on the AppCall; no inner txns.
    expect(lastDepositMbrCall!.staticFeeMicroAlgo).toBe(BigInt(2 * MIN_FEE))
    expect(lastDepositMbrCall!.signerPresent).toBe(true)
    // The payment leg rides as a TransactionWithSigner under args.payment.
    const payment = (lastDepositMbrCall!.args as { payment?: { txn: algosdk.Transaction } }).payment
    expect(payment).toBeDefined()
    const payTxn = payment!.txn
    expect(payTxn.sender.toString()).toBe(PAYER_ADDRESS)
    expect(payTxn.payment!.receiver.toString()).toBe(APP_ADDRESS)
    expect(payTxn.payment!.amount).toBe(250_000n)
    expect(BigInt(payTxn.fee)).toBe(0n)
  })

  it('uses NoOp on a top-up (optIn=false)', async () => {
    const { composeDepositMbr } = await import('./escrow.ts')
    await composeDepositMbr(PAYER_ADDRESS, 100_000n, /* optIn */ false, stubSigner)
    expect(lastDepositMbrCall!.onComplete).toBe(algosdk.OnApplicationComplete.NoOpOC)
  })

  it('rejects a non-positive amount before any submit', async () => {
    const { composeDepositMbr } = await import('./escrow.ts')
    await expect(composeDepositMbr(PAYER_ADDRESS, 0n, true, stubSigner)).rejects.toThrow(
      /amount must be > 0/,
    )
    expect(lastDepositMbrCall).toBeNull()
  })
})

describe('composeWithdrawMbr', () => {
  it('passes the amount and budgets 2x-minFee (1 outer + 1 refund inner)', async () => {
    const { composeWithdrawMbr } = await import('./escrow.ts')
    const txid = await composeWithdrawMbr(PAYER_ADDRESS, 50_000n, stubSigner)
    expect(txid).toBe('W'.repeat(52))
    expect(lastWithdrawMbrCall!.sender).toBe(PAYER_ADDRESS)
    expect(lastWithdrawMbrCall!.args).toMatchObject({ amount: 50_000n })
    expect(lastWithdrawMbrCall!.staticFeeMicroAlgo).toBe(BigInt(2 * MIN_FEE))
    expect(lastWithdrawMbrCall!.signerPresent).toBe(true)
  })

  it('rejects a non-positive amount before any submit', async () => {
    const { composeWithdrawMbr } = await import('./escrow.ts')
    await expect(composeWithdrawMbr(PAYER_ADDRESS, 0n, stubSigner)).rejects.toThrow(
      /amount must be > 0/,
    )
    expect(lastWithdrawMbrCall).toBeNull()
  })
})

describe('composeCloseDeposit', () => {
  it('routes through the CloseOut path and budgets 2x-minFee', async () => {
    const { composeCloseDeposit } = await import('./escrow.ts')
    const txid = await composeCloseDeposit(PAYER_ADDRESS, stubSigner)
    expect(txid).toBe('C'.repeat(52))
    expect(lastCloseDepositCall!.sender).toBe(PAYER_ADDRESS)
    expect(lastCloseDepositCall!.staticFeeMicroAlgo).toBe(BigInt(2 * MIN_FEE))
    expect(lastCloseDepositCall!.signerPresent).toBe(true)
  })
})

describe('resolvePayerDeposit', () => {
  it('decodes the [algoBalance, openTickets] tuple', async () => {
    const { resolvePayerDeposit } = await import('./escrow.ts')
    payerDepositReturn = [500_000n, 3n]
    const dep = await resolvePayerDeposit(PAYER_ADDRESS)
    expect(dep).toEqual({ algoBalance: 500_000n, openTickets: 3n })
    expect(payerDepositCalls).toBe(1)
    // Read the payer's pool, but simulate as the (funded) app account — the
    // payer rides in accountReferences, not as the fee-bearing sender.
    expect(lastPayerDepositSender).toBe(algosdk.getApplicationAddress(ESCROW_APP_ID).toString())
  })

  it('returns the {0n, 0n} zero tuple for a payer with no pool (not opted in)', async () => {
    const { resolvePayerDeposit } = await import('./escrow.ts')
    // Default payerDepositReturn is [0n, 0n] — the contract probes
    // app_opted_in and returns a zero tuple rather than reverting.
    const dep = await resolvePayerDeposit(PAYER_ADDRESS)
    expect(dep).toEqual({ algoBalance: 0n, openTickets: 0n })
  })
})

describe('resolveFreeTicketAllowance', () => {
  it('maps the (remaining, resetAt, limit) tuple — resetAt seconds → ms', async () => {
    const { resolveFreeTicketAllowance } = await import('./escrow.ts')
    // Confirmed order against the live MainNet quota box (used=3, cap=20):
    // remaining=17, resetAt=1784755483 (windowStart+86400), limit=20.
    freeTicketAllowanceReturn = [17n, 1784755483n, 20n]
    const a = await resolveFreeTicketAllowance(PAYER_ADDRESS)
    expect(a).toEqual({ remaining: 17n, limit: 20n, resetAtMs: 1784755483 * 1000 })
    // Simulate as the funded app account; the payer rides in accountReferences.
    expect(lastFreeTicketAllowanceSender).toBe(
      algosdk.getApplicationAddress(ESCROW_APP_ID).toString(),
    )
    expect(lastFreeTicketAllowanceArgs).toEqual([PAYER_ADDRESS])
    expect(lastFreeTicketAllowanceAccountRefs).toEqual([PAYER_ADDRESS])
  })

  it('reports a full, window-less allowance for an account with no box yet', async () => {
    const { resolveFreeTicketAllowance } = await import('./escrow.ts')
    // No-box: remaining === limit and resetAt is a projected now+window.
    freeTicketAllowanceReturn = [20n, 1784758306n, 20n]
    const a = await resolveFreeTicketAllowance(PAYER_ADDRESS)
    expect(a).toEqual({ remaining: 20n, limit: 20n, resetAtMs: 1784758306 * 1000 })
  })

  it('throws on stale bindings (method absent from the generated client)', async () => {
    const { resolveFreeTicketAllowance } = await import('./escrow.ts')
    freeTicketAllowancePresent = false
    await expect(resolveFreeTicketAllowance(PAYER_ADDRESS)).rejects.toThrow(/stale/i)
  })

  it('fails soft to null when the deployed app lacks the method / algod errors', async () => {
    const { resolveFreeTicketAllowance } = await import('./escrow.ts')
    freeTicketAllowanceError = new Error('logic eval error: unknown method')
    expect(await resolveFreeTicketAllowance(PAYER_ADDRESS)).toBeNull()
  })

  it('fails soft to null on an unexpected return shape', async () => {
    const { resolveFreeTicketAllowance } = await import('./escrow.ts')
    freeTicketAllowanceReturn = [17n, 1784755483n] // short tuple
    expect(await resolveFreeTicketAllowance(PAYER_ADDRESS)).toBeNull()
  })
})

describe('composeSettle', () => {
  const FIXTURE_TICKET_ID = new Uint8Array(16).fill(0x42)
  const FIXTURE_AMOUNT = 12345n
  // Headroom above FIXTURE_AMOUNT, so all 3 disbursement inners fire.
  const FIXTURE_MAX_PRICE = 20000n
  const FIXTURE_DIGEST = new Uint8Array(32).fill(0x43)
  const FIXTURE_TTFT_MS = 120n
  const FIXTURE_DECODE_MS = 453n
  const OPERATOR_PAYMENT_ADDR = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY5HFKQ'

  it('passes ticketId / amountCharged / digest / ttftMs / decodeMs / counts / usage-types / asOperator=false to the typed client', async () => {
    const { composeSettle } = await import('./escrow.ts')
    await composeSettle({
      ticketIdRaw: FIXTURE_TICKET_ID,
      amountCharged: FIXTURE_AMOUNT,
      maxPrice: FIXTURE_MAX_PRICE,
      receiptDigest: FIXTURE_DIGEST,
      ttftMs: FIXTURE_TTFT_MS,
      decodeMs: FIXTURE_DECODE_MS,
      inputTokens: FIXTURE_INPUT_TOKENS,
      outputTokens: FIXTURE_OUTPUT_TOKENS,
      outputUsageType: FIXTURE_OUTPUT_USAGE_TYPE,
      auxOutputUsageType: FIXTURE_AUX_OUTPUT_USAGE_TYPE,
      auxOutputCount: FIXTURE_AUX_OUTPUT_COUNT,
      payerAddress: PAYER_ADDRESS,
      operatorPaymentAddr: OPERATOR_PAYMENT_ADDR,
    })
    expect(lastSettleCall).not.toBeNull()
    expect(lastSettleCall!.sender).toBe(PAYER_ADDRESS)
    // composeSettle no longer passes an explicit signer — the composer
    // resolves it from the runtime mapping via getSigner(sender).
    expect(lastSettleCall!.signer).toBeUndefined()
    const a = lastSettleCall!.args as {
      ticketId: Uint8Array
      amountCharged: bigint
      receiptDigest: Uint8Array
      ttftMs: bigint
      decodeMs: bigint
      inputCount: bigint
      outputCount: bigint
      outputUsageType: bigint
      auxOutputUsageType: bigint
      auxOutputCount: bigint
      asOperator: boolean
    }
    expect(a.ticketId).toEqual(FIXTURE_TICKET_ID)
    expect(a.amountCharged).toBe(FIXTURE_AMOUNT)
    expect(a.receiptDigest).toEqual(FIXTURE_DIGEST)
    expect(a.ttftMs).toBe(FIXTURE_TTFT_MS)
    expect(a.decodeMs).toBe(FIXTURE_DECODE_MS)
    // The typed-client ABI keys are inputCount / outputCount (the *Count wire
    // rename); composeSettle maps its SettleArgs.inputTokens / outputTokens onto
    // them and forwards the v2 usage-type discriminators verbatim.
    expect(a.inputCount).toBe(FIXTURE_INPUT_TOKENS)
    expect(a.outputCount).toBe(FIXTURE_OUTPUT_TOKENS)
    expect(a.outputUsageType).toBe(FIXTURE_OUTPUT_USAGE_TYPE)
    expect(a.auxOutputUsageType).toBe(FIXTURE_AUX_OUTPUT_USAGE_TYPE)
    expect(a.auxOutputCount).toBe(FIXTURE_AUX_OUTPUT_COUNT)
    // Standalone payer-side ack: contract dispatches on asOperator and
    // asserts Txn.sender == ticket.payer when false.
    expect(a.asOperator).toBe(false)
  })

  it('opts into populateAppCallResources AND attaches explicit foreign accounts + assets', async () => {
    const { composeSettle } = await import('./escrow.ts')
    await composeSettle({
      ticketIdRaw: FIXTURE_TICKET_ID,
      amountCharged: FIXTURE_AMOUNT,
      maxPrice: FIXTURE_MAX_PRICE,
      receiptDigest: FIXTURE_DIGEST,
      ttftMs: FIXTURE_TTFT_MS,
      decodeMs: FIXTURE_DECODE_MS,
      inputTokens: FIXTURE_INPUT_TOKENS,
      outputTokens: FIXTURE_OUTPUT_TOKENS,
      outputUsageType: FIXTURE_OUTPUT_USAGE_TYPE,
      auxOutputUsageType: FIXTURE_AUX_OUTPUT_USAGE_TYPE,
      auxOutputCount: FIXTURE_AUX_OUTPUT_COUNT,
      payerAddress: PAYER_ADDRESS,
      operatorPaymentAddr: OPERATOR_PAYMENT_ADDR,
    })
    expect(lastSettleCall!.populateAppCallResources).toBe(true)
    expect(lastSettleCall!.accountReferences).toEqual([
      PAYER_ADDRESS,
      OPERATOR_PAYMENT_ADDR,
      TREASURY_ADDRESS,
    ])
    expect(lastSettleCall!.accountReferences).toHaveLength(3)
    expect(lastSettleCall!.accountReferences![2]).toBe(TREASURY_ADDRESS)
    // settle reads no HAY (the fee discount is retired) — only USDC rides
    // as a foreign asset for the disbursement inner-axfers.
    expect(lastSettleCall!.assetReferences).toEqual([USDC_ASSET_ID])
    expect(lastSettleCall!.assetReferences).toHaveLength(1)
  })

  // 1 outer + 1 finalize op-up + the disbursement inners this settle actually
  // fires. No on-chain ed25519verify anymore — the operator's Algorand
  // signature on gtxn[0] of the atomic settle group (or the standalone watchdog
  // settle) authenticates the args via consensus.
  it.each([
    { name: 'free model: no disbursement inners', charged: 0n, maxPrice: 0n, slots: 2 },
    { name: 'zero charge (failed request): refund only', charged: 0n, maxPrice: 20000n, slots: 3 },
    { name: 'paid with headroom: all 3 inners', charged: 12345n, maxPrice: 20000n, slots: 5 },
    { name: 'paid, ticket spent exactly: no refund', charged: 20000n, maxPrice: 20000n, slots: 4 },
  ])('budgets $slots x minFee for $name', async ({ charged, maxPrice, slots }) => {
    const { composeSettle } = await import('./escrow.ts')
    const result = await composeSettle({
      ticketIdRaw: FIXTURE_TICKET_ID,
      amountCharged: charged,
      maxPrice,
      receiptDigest: FIXTURE_DIGEST,
      ttftMs: FIXTURE_TTFT_MS,
      decodeMs: FIXTURE_DECODE_MS,
      inputTokens: FIXTURE_INPUT_TOKENS,
      outputTokens: FIXTURE_OUTPUT_TOKENS,
      outputUsageType: FIXTURE_OUTPUT_USAGE_TYPE,
      auxOutputUsageType: FIXTURE_AUX_OUTPUT_USAGE_TYPE,
      auxOutputCount: FIXTURE_AUX_OUTPUT_COUNT,
      payerAddress: PAYER_ADDRESS,
      operatorPaymentAddr: OPERATOR_PAYMENT_ADDR,
    })
    expect(lastSettleCall!.staticFeeMicroAlgo).toBe(BigInt(slots * MIN_FEE))
    expect(result.txid).toBe(settleTxId)
    expect(result.feeMicroalgos).toBe(slots * MIN_FEE)
  })

  it('rejects malformed input lengths before submit', async () => {
    const { composeSettle } = await import('./escrow.ts')
    await expect(
      composeSettle({
        ticketIdRaw: new Uint8Array(15),
        amountCharged: FIXTURE_AMOUNT,
        maxPrice: FIXTURE_MAX_PRICE,
        receiptDigest: FIXTURE_DIGEST,
        ttftMs: FIXTURE_TTFT_MS,
        decodeMs: FIXTURE_DECODE_MS,
        inputTokens: FIXTURE_INPUT_TOKENS,
        outputTokens: FIXTURE_OUTPUT_TOKENS,
        outputUsageType: FIXTURE_OUTPUT_USAGE_TYPE,
        auxOutputUsageType: FIXTURE_AUX_OUTPUT_USAGE_TYPE,
        auxOutputCount: FIXTURE_AUX_OUTPUT_COUNT,
        payerAddress: PAYER_ADDRESS,
        operatorPaymentAddr: OPERATOR_PAYMENT_ADDR,
      }),
    ).rejects.toThrow(/ticket id must be 16 bytes/)
    await expect(
      composeSettle({
        ticketIdRaw: FIXTURE_TICKET_ID,
        amountCharged: FIXTURE_AMOUNT,
        maxPrice: FIXTURE_MAX_PRICE,
        receiptDigest: new Uint8Array(31),
        ttftMs: FIXTURE_TTFT_MS,
        decodeMs: FIXTURE_DECODE_MS,
        inputTokens: FIXTURE_INPUT_TOKENS,
        outputTokens: FIXTURE_OUTPUT_TOKENS,
        outputUsageType: FIXTURE_OUTPUT_USAGE_TYPE,
        auxOutputUsageType: FIXTURE_AUX_OUTPUT_USAGE_TYPE,
        auxOutputCount: FIXTURE_AUX_OUTPUT_COUNT,
        payerAddress: PAYER_ADDRESS,
        operatorPaymentAddr: OPERATOR_PAYMENT_ADDR,
      }),
    ).rejects.toThrow(/digest must be 32 bytes/)
    expect(settleSendCalls).toBe(0)
  })
})

describe('resolveEscrowGlobals (via composeSettle)', () => {
  const FIXTURE_TICKET_ID = new Uint8Array(16).fill(0x42)
  const FIXTURE_AMOUNT = 12345n
  const FIXTURE_MAX_PRICE = 20000n
  const FIXTURE_DIGEST = new Uint8Array(32).fill(0x43)
  const OPERATOR_PAYMENT_ADDR = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY5HFKQ'

  const settleArgs = () => ({
    ticketIdRaw: FIXTURE_TICKET_ID,
    amountCharged: FIXTURE_AMOUNT,
    maxPrice: FIXTURE_MAX_PRICE,
    receiptDigest: FIXTURE_DIGEST,
    ttftMs: 0n,
    decodeMs: 0n,
    inputTokens: FIXTURE_INPUT_TOKENS,
    outputTokens: FIXTURE_OUTPUT_TOKENS,
    outputUsageType: FIXTURE_OUTPUT_USAGE_TYPE,
    auxOutputUsageType: FIXTURE_AUX_OUTPUT_USAGE_TYPE,
    auxOutputCount: FIXTURE_AUX_OUTPUT_COUNT,
    payerAddress: PAYER_ADDRESS,
    operatorPaymentAddr: OPERATOR_PAYMENT_ADDR,
  })

  it('caches globals across calls — one getAll() round-trip per process', async () => {
    const { composeSettle } = await import('./escrow.ts')
    await composeSettle(settleArgs())
    await composeSettle(settleArgs())
    expect(globalGetAllCalls).toBe(1)
  })

  it('throws when treasury is missing from contract global state', async () => {
    escrowGlobalsReturn = {
      usdcAssetId: USDC_ASSET_ID,
    }
    const { composeSettle } = await import('./escrow.ts')
    await expect(composeSettle(settleArgs())).rejects.toThrow(/treasury/)
    expect(settleSendCalls).toBe(0)
  })

  it('throws when usdcAssetId is missing from contract global state', async () => {
    escrowGlobalsReturn = {
      treasury: TREASURY_ADDRESS,
    }
    const { composeSettle } = await import('./escrow.ts')
    await expect(composeSettle(settleArgs())).rejects.toThrow(/usdcAssetId/)
    expect(settleSendCalls).toBe(0)
  })

  it('carries only USDC in assetReferences — settle reads no HAY', async () => {
    // The HAY fee discount is retired, so settle disburses in USDC only and
    // no HAY asset reference rides along.
    const { composeSettle } = await import('./escrow.ts')
    await expect(composeSettle(settleArgs())).resolves.toBeDefined()
    expect(settleSendCalls).toBe(1)
    expect(lastSettleCall!.assetReferences).toEqual([USDC_ASSET_ID])
  })
})

describe('composeRefundInactive', () => {
  const FIXTURE_TICKET_ID = new Uint8Array(16).fill(0x42)

  it('passes ticketId to the typed client with payer-only foreign account + USDC asset reference', async () => {
    const { composeRefundInactive } = await import('./escrow.ts')
    const result = await composeRefundInactive({
      ticketIdRaw: FIXTURE_TICKET_ID,
      payerAddress: PAYER_ADDRESS,
    })
    expect(refundInactiveSendCalls).toBe(1)
    expect(lastRefundInactiveCall).not.toBeNull()
    expect(lastRefundInactiveCall!.sender).toBe(PAYER_ADDRESS)
    // signer resolved via getSigner(sender), not passed explicitly.
    expect(lastRefundInactiveCall!.signer).toBeUndefined()
    const a = lastRefundInactiveCall!.args as { ticketId: Uint8Array }
    expect(a.ticketId).toEqual(FIXTURE_TICKET_ID)
    // refundInactive's only inner-pay receiver is the payer (the USDC
    // refund). The box-MBR ALGO is released to the pool, not inner-refunded.
    expect(lastRefundInactiveCall!.accountReferences).toEqual([PAYER_ADDRESS])
    expect(lastRefundInactiveCall!.assetReferences).toEqual([USDC_ASSET_ID])
    expect(lastRefundInactiveCall!.populateAppCallResources).toBe(true)
    expect(result.txid).toBe(refundInactiveTxId)
  })

  it('budgets a 2x-minFee flat fee (1 outer + 1 USDC refund inner)', async () => {
    const { composeRefundInactive } = await import('./escrow.ts')
    await composeRefundInactive({
      ticketIdRaw: FIXTURE_TICKET_ID,
      payerAddress: PAYER_ADDRESS,
    })
    expect(lastRefundInactiveCall!.staticFeeMicroAlgo).toBe(BigInt(2 * MIN_FEE))
  })

  it('rejects a malformed ticket id length before submit', async () => {
    const { composeRefundInactive } = await import('./escrow.ts')
    await expect(
      composeRefundInactive({
        ticketIdRaw: new Uint8Array(15),
        payerAddress: PAYER_ADDRESS,
      }),
    ).rejects.toThrow(/ticket id must be 16 bytes/)
    expect(refundInactiveSendCalls).toBe(0)
  })
})
