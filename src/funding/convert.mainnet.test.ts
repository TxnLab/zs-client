// @vitest-environment node
/**
 * Simulates a real USDC→ALGO swap group against live mainnet state, with the
 * caller's leg capped by `capOwnLegValidity`: nothing is signed by the caller,
 * nothing is sent, nothing is spent. It is the check, short of a real swap,
 * that the router's contracts and the ledger still accept the group once the
 * caller's leg is valid for 10 rounds instead of the router's 1,000.
 *
 * The quote and the unsigned transactions come straight from the router
 * through `./router-client` (the browser path, with its public key). The
 * router's own legs are signed for real by the SDK with the key material the
 * router hands back; the caller's leg goes with an empty signature, which
 * `allowEmptySignatures` accepts.
 *
 * Gated, since it needs the network and an account to stand in:
 *
 *   RUN_MAINNET_SWAP_SIMULATE=1 SIM_SWAP_ADDRESS=<address> pnpm vitest run src/funding/convert.mainnet
 *
 * SIM_SWAP_ADDRESS is any mainnet account holding at least 1 USDC (asset
 * 31566704) and some ALGO above its minimum balance; with empty signatures
 * algod does not ask who could really sign.
 */
import { SwapComposer, type SwapTransaction } from '@txnlab/haystack-router'
import algosdk from 'algosdk'
import { describe, expect, it } from 'vitest'

import { capOwnLegValidity } from './convert'
import { fetchSwapQuote, fetchSwapTxns } from './router-client'
import { deserializeSwapQuote } from './router-wire'

const GATE = process.env.RUN_MAINNET_SWAP_SIMULATE === '1'

const ALGOD = 'https://mainnet-api.4160.nodely.dev'
const USDC = 31566704n
const ONE_USDC = 1_000_000n
const VALID_ROUNDS = 10n

const algod = new algosdk.Algodv2('', ALGOD, '')

describe.skipIf(!GATE)('capped USDC→ALGO swap group, simulated on mainnet', () => {
  it('is accepted with the caller’s leg valid for 10 rounds', async () => {
    const address = process.env.SIM_SWAP_ADDRESS
    if (!address) throw new Error('SIM_SWAP_ADDRESS must name a mainnet account holding USDC')

    const quote = await fetchSwapQuote({
      data: { fromASAID: USDC.toString(), toASAID: '0', amount: ONE_USDC.toString(), address },
    })
    const { txns } = await fetchSwapTxns({ data: { quote, address, slippage: 1 } })
    const { lastRound } = await algod.status().do()
    const { firstValid: currentRound } = await algod.getTransactionParams().do()
    const capped = capOwnLegValidity(txns, VALID_ROUNDS, currentRound)

    const swap = new SwapComposer({
      quote: deserializeSwapQuote(quote),
      swapTxns: capped as SwapTransaction[],
      algodClient: algod,
      address,
      signer: algosdk.makeEmptyTransactionSigner(),
    })
    const signed = (await swap.sign()).map((blob) => algosdk.decodeSignedTransaction(blob))

    // An empty signature still names its authorizer, so a rekeyed stand-in
    // needs its auth address on the caller's legs.
    const { authAddr } = await algod.accountInformation(address).do()
    const stxns = signed.map((stxn) =>
      authAddr && stxn.txn.sender.toString() === address
        ? new algosdk.SignedTransaction({ txn: stxn.txn, sgnr: authAddr })
        : stxn,
    )

    const response = await algod
      .simulateTransactions(
        new algosdk.modelsv2.SimulateRequest({
          txnGroups: [new algosdk.modelsv2.SimulateRequestTransactionGroup({ txns: stxns })],
          allowEmptySignatures: true,
        }),
      )
      .do()

    const own = signed.filter((s) => s.txn.sender.toString() === address && s.txn.type === 'axfer')
    expect(own).toHaveLength(1)
    expect(own[0].txn.lastValid).toBe(own[0].txn.firstValid + VALID_ROUNDS)
    // The window starts at our node's round, however stale the router's
    // params were (seen 64 rounds behind): counted from the router's
    // first-valid, it could end before the group is sent.
    expect(lastRound - own[0].txn.firstValid).toBeLessThanOrEqual(3n)
    expect(response.txnGroups[0].failureMessage).toBeUndefined()
  }, 60_000)
})
