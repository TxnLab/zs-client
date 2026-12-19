// @vitest-environment node
/**
 * Live-on-TestNet integration test for `sweepAccount`. Gated behind
 * `RUN_TESTNET_SWEEP=1` because it (a) costs real TestNet ALGO from the
 * configured funder, (b) hits the public TestNet algod endpoint, and (c)
 * irreversibly closes the throwaway source account.
 *
 * Run with:
 *
 *   RUN_TESTNET_SWEEP=1 pnpm test src/auth/account-sweep.testnet
 *
 * Required env (typically loaded from `.env.local` — but Vitest does NOT
 * load `.env` files automatically, so source them or pass them inline):
 *
 *   VITE_ALGOD_NETWORK=testnet            (default; can be omitted)
 *   VITE_FUNDER_MNEMONIC=<25-word mnemonic of a funded TestNet account>
 *   VITE_ZS_USDC_ASA_ID=749134291      (TestNet vUSDC)
 *
 * Flow:
 *   1. Generate two throwaway algosdk accounts (source, destination).
 *   2. Funder seeds source with ALGO + opts source in to USDC + transfers
 *      a small USDC amount.
 *   3. sweepAccount(source → destination) — single atomic group, mixing
 *      raw-Ed25519 byte-signers for source and destination.
 *   4. Assert: destination holds the USDC; source is closed (algod
 *      returns 0 ALGO / empty assets, or 404).
 *
 * The integration uses raw-Ed25519 byte-signers (via @noble/ed25519) rather
 * than the worker. This isolates the sweep core's algorithm — group
 * composition, signer routing, closeAssetTo / closeRemainderTo semantics —
 * from the worker's dual-rootKey wire-up, which is covered separately by
 * worker-protocol.auxiliary.test.ts. The full end-to-end (worker holding
 * the auxiliary rootKey on a real TestNet sweep) lands when the consumer
 * prompts add the auxiliary loaders.
 */
import { describe, it, expect } from 'vitest'
import { AlgoAmount } from '@algorandfoundation/algokit-utils/types/amount'
import * as ed from '@noble/ed25519'
import algosdk from 'algosdk'

const GATE = process.env.RUN_TESTNET_SWEEP === '1'

interface ByteSigner {
  sign(message: Uint8Array): Promise<Uint8Array>
}

// algosdk.Account.sk is 64 bytes (ed25519 RFC-8032 seed||pubkey); @noble
// takes the 32-byte seed only.
function makeRawByteSigner(sk: Uint8Array): ByteSigner {
  const seed = sk.slice(0, 32)
  return {
    async sign(message: Uint8Array): Promise<Uint8Array> {
      return ed.signAsync(message, seed)
    },
  }
}

describe.skipIf(!GATE)('sweepAccount — live TestNet', () => {
  it('moves ALGO + USDC from a throwaway source to a fresh destination', async () => {
    const mnemonic = process.env.VITE_FUNDER_MNEMONIC
    const usdcRaw = process.env.VITE_ZS_USDC_ASA_ID
    if (!mnemonic) throw new Error('VITE_FUNDER_MNEMONIC required')
    if (!usdcRaw) throw new Error('VITE_ZS_USDC_ASA_ID required')
    const usdcAssetId = BigInt(usdcRaw)

    // Stub the env so the module-level resolvers in algod.ts pick up
    // testnet endpoints under the Node environment.
    if (!process.env.VITE_ALGOD_NETWORK) process.env.VITE_ALGOD_NETWORK = 'testnet'

    // Import after env is in place so getAlgorandClient() sees testnet.
    const { getAlgodClient, getAlgorandClient } = await import('../algorand/algod.ts')
    const { sweepAccount } = await import('./account-sweep.ts')

    const algorand = getAlgorandClient()
    const algod = getAlgodClient()

    const funder = algosdk.mnemonicToSecretKey(mnemonic)
    const source = algosdk.generateAccount()
    const destination = algosdk.generateAccount()

    const sourceAddr = source.addr.toString()
    const destAddr = destination.addr.toString()

    const SEED_ALGO = 5_000_000n
    const USDC_AMOUNT = 100_000_000n // 100 vUSDC (6 decimals)

    // Stage 1: fund source — funder-signed payment, source-signed opt-in,
    // funder-signed USDC transfer. Source-signed leg uses a basic signer
    // tied to source.sk.
    const setupGroup = algorand.newGroup()
    setupGroup.addPayment({
      sender: funder.addr.toString(),
      receiver: sourceAddr,
      amount: AlgoAmount.MicroAlgo(SEED_ALGO),
      signer: algosdk.makeBasicAccountTransactionSigner(funder),
      note: 'sweep-test seed',
    })
    setupGroup.addAssetOptIn({
      sender: sourceAddr,
      assetId: usdcAssetId,
      signer: algosdk.makeBasicAccountTransactionSigner(source),
      note: 'sweep-test optin',
    })
    setupGroup.addAssetTransfer({
      sender: funder.addr.toString(),
      receiver: sourceAddr,
      assetId: usdcAssetId,
      amount: USDC_AMOUNT,
      signer: algosdk.makeBasicAccountTransactionSigner(funder),
      note: 'sweep-test usdc-fund',
    })
    await setupGroup.send()

    // Stage 2: the sweep under test. Wrap each algosdk account as a raw
    // byte-signer so sweepAccount's makeAccountTransactionSigner adapter
    // can drive them like worker-backed signers.
    const sourceSigner = makeRawByteSigner(source.sk)
    const destSigner = makeRawByteSigner(destination.sk)

    const result = await sweepAccount({
      sourceAddress: sourceAddr,
      sourceSigner,
      destinationAddress: destAddr,
      destinationSigner: destSigner,
    })

    expect(result.status).toBe('full-sweep-closed')
    expect(result.sourceClosed).toBe(true)
    expect(result.assetIdsSwept.map((id) => id.toString())).toEqual([usdcAssetId.toString()])

    // Verify on-chain state.
    const destInfo = await algod.accountInformation(destAddr).do()
    const destUsdc = destInfo.assets?.find((a) => BigInt(a.assetId) === usdcAssetId)
    expect(destUsdc).toBeDefined()
    expect(BigInt(destUsdc!.amount)).toBe(USDC_AMOUNT)
    // Destination got the source's spendable ALGO minus group fees.
    expect(BigInt(destInfo.amount)).toBeGreaterThan(0n)

    // Source is closed: amount === 0 and no asset holdings.
    const sourceInfo = await algod.accountInformation(sourceAddr).do()
    expect(BigInt(sourceInfo.amount)).toBe(0n)
    expect(sourceInfo.assets ?? []).toHaveLength(0)
  }, 120_000)
})
