// @vitest-environment node
/**
 * The swap watch against mainnet's own history: read-only, nothing signed or
 * sent. The unit tests feed the watch block lists a test wrote; this is the
 * check that a live algod's answers are the shape `readBlockTxIds` takes them
 * for, and that the watch reaches both verdicts from them.
 *
 * Gated, since it needs the network:
 *
 *   RUN_MAINNET_SWAP_WATCH=1 pnpm vitest run src/connect/swap-watch.mainnet
 */
import algosdk from 'algosdk'
import { describe, expect, it } from 'vitest'

import { readBlockTxIds, readCheckedParams } from './chain'
import { SWAP_VALIDITY_ROUNDS, watchSwap, type SwapWatchDeps } from './swap-watch'

const GATE = process.env.RUN_MAINNET_SWAP_WATCH === '1'

const algod = new algosdk.Algodv2('', 'https://mainnet-api.4160.nodely.dev', '')
const TIMEOUT_MS = 20_000

// One leg of a setup swap this app sent on 2026-12-03, before swaps were
// capped: first valid in FIRST_VALID, confirmed two rounds later.
const SWAP_LEG = 'ADWA3ZBD7XIFWDMK25XJXRND4WMAPXCQORUQ4Q6CHROQLMB3IOHA'
const FIRST_VALID = 67537199n
const CONFIRMED = 67537201n

// The id of a transaction built here and never sent, so in no block.
const NEVER_SENT = algosdk
  .makePaymentTxnWithSuggestedParamsFromObject({
    sender: algosdk.getApplicationAddress(1),
    receiver: algosdk.getApplicationAddress(1),
    amount: 0,
    suggestedParams: {
      fee: 1000,
      flatFee: true,
      minFee: 1000,
      firstValid: FIRST_VALID,
      lastValid: FIRST_VALID + SWAP_VALIDITY_ROUNDS,
      genesisID: 'mainnet-v1.0',
      genesisHash: algosdk.base64ToBytes('wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8='),
    },
  })
  .txID()

function deps(over: Partial<SwapWatchDeps> = {}) {
  const read: bigint[] = []
  let pauses = 0
  const d: SwapWatchDeps = {
    checkNetwork: async () => {
      await readCheckedParams('mainnet', TIMEOUT_MS, algod)
    },
    blockTxIds: (round) => {
      read.push(round)
      return readBlockTxIds(round, TIMEOUT_MS, algod)
    },
    // History is all there: a pass that fails here is a failure of the test,
    // not something to wait out.
    pause: async () => {
      pauses++
    },
    now: () => performance.now(),
    ...over,
  }
  return { d, read, pauses: () => pauses }
}

const window = { firstValid: FIRST_VALID, lastValid: FIRST_VALID + SWAP_VALIDITY_ROUNDS }

describe.skipIf(!GATE)('the swap watch on mainnet history', () => {
  it('finds a swap in the block it confirmed in, and reads no further', async () => {
    const { d, read, pauses } = deps()
    const verdict = await watchSwap({ txIds: [NEVER_SENT, SWAP_LEG], ...window }, d)
    expect(verdict).toEqual({ kind: 'confirmed', round: CONFIRMED })
    expect(read).toEqual([FIRST_VALID, FIRST_VALID + 1n, CONFIRMED])
    expect(pauses()).toBe(0)
  }, 60_000)

  it('calls a transaction in none of its rounds expired, having read them all', async () => {
    const { d, read, pauses } = deps()
    const verdict = await watchSwap({ txIds: [NEVER_SENT], ...window }, d)
    expect(verdict).toEqual({ kind: 'expired' })
    expect(read).toHaveLength(Number(SWAP_VALIDITY_ROUNDS) + 1)
    expect(pauses()).toBe(0)
  }, 120_000)

  it('cannot read a round the node has not reached', async () => {
    const { lastRound } = await algod.status().do()
    await expect(readBlockTxIds(lastRound + 1000n, TIMEOUT_MS, algod)).rejects.toThrow()
  }, 60_000)

  it('never calls a swap expired from a node checked against another network', async () => {
    let clock = 0
    const { d, read } = deps({
      checkNetwork: async () => {
        await readCheckedParams('testnet', TIMEOUT_MS, algod)
      },
      // Each failed pass is taken to have cost a minute, so the watch ends
      // after a few real reads.
      now: () => (clock += 60_000),
    })
    const verdict = await watchSwap({ txIds: [NEVER_SENT], ...window }, d)
    expect(verdict).toEqual({ kind: 'unknown' })
    expect(read).toEqual([])
  }, 120_000)
})
