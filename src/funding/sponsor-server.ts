/**
 * Sponsored free-trial faucet — server-only.
 *
 * A brand-new passkey account holds 0 ALGO and can't opt into USDC or the
 * escrow app, so it can't open even a *free* (cost = 0) ticket. This endpoint
 * seeds it exactly the setup MBR ({@link SPONSOR_GRANT_MICROALGOS}, ~0.74 ALGO)
 * — no USDC — after passing an anti-sybil gate; the client's existing self-fund
 * path (`ensureSessionFunded`) then provisions the opt-ins, a two-slot MBR pool
 * and the free-quota box, and the account chats on free models only.
 *
 * This is the mainnet analog of the old browser-inlined `VITE_FUNDER_MNEMONIC`
 * testnet funder: the funder key lives here in a server-only, rotatable env var
 * (`SPONSOR_FUNDER_MNEMONIC`) and never reaches the bundle. Mirrors the
 * `coinbase-server.ts` createServerFn secret-holding pattern.
 *
 * This file is the thin `createServerFn` wrapper — the tested anti-sybil
 * sequencing lives in `sponsor-grant.ts` ({@link executeSponsorGrant}); here we
 * just inject the real Turnstile / algod / funder implementations.
 *
 * The static IPFS build never invokes this (no server); it stays self-fund.
 */
import { createServerFn } from '@tanstack/react-start'
import { AlgoAmount } from '@algorandfoundation/algokit-utils/types/amount'
import algosdk from 'algosdk'

import { explorerTxUrl, getAlgodClient, getAlgorandClient } from '../algorand/algod'
import { SPONSOR_GRANT_MICROALGOS } from './funding-floor'
import { executeSponsorGrant, type SponsorInput, type SponsorResult } from './sponsor-grant'
import { type SponsorGateConfig } from './sponsor-gate'
import { resolveSponsorStore } from './sponsor-store'
import { requestIp, verifyTurnstile } from './turnstile'

export type { SponsorDeclineReason, SponsorResult } from './sponsor-grant'

function validateInput(input: unknown): SponsorInput {
  if (typeof input !== 'object' || input === null) {
    throw new Error('sponsor request body is required')
  }
  const { account, credentialId, turnstileToken } = input as Record<string, unknown>
  // Cheap shape check only (58-char base32); the full checksum validation runs
  // server-side in executeSponsorGrant, keeping algosdk out of the validator.
  if (typeof account !== 'string' || !/^[A-Z2-7]{58}$/.test(account)) {
    throw new Error('account must be a 58-char Algorand address')
  }
  if (typeof credentialId !== 'string' || credentialId.length === 0 || credentialId.length > 512) {
    throw new Error('credentialId must be a non-empty string')
  }
  if (
    typeof turnstileToken !== 'string' ||
    turnstileToken.length === 0 ||
    turnstileToken.length > 4096
  ) {
    throw new Error('turnstileToken is required')
  }
  return { account, credentialId, turnstileToken }
}

function resolveGateConfig(): SponsorGateConfig {
  const dailyBudget = process.env.SPONSOR_DAILY_BUDGET_MICROALGOS
  if (!dailyBudget) {
    throw new Error('SPONSOR_DAILY_BUDGET_MICROALGOS is required to run the sponsor faucet')
  }
  const perIpRaw = process.env.SPONSOR_PER_IP_DAILY
  const perIp = perIpRaw ? Number(perIpRaw) : 1
  return {
    grantMicroalgos: SPONSOR_GRANT_MICROALGOS,
    dailyBudgetMicroalgos: BigInt(dailyBudget),
    perIpDaily: Number.isInteger(perIp) && perIp > 0 ? perIp : 1,
  }
}

async function fundAccount(mnemonic: string, receiver: string, amount: bigint): Promise<string> {
  const funder = algosdk.mnemonicToSecretKey(mnemonic)
  const result = await getAlgorandClient()
    .newGroup()
    .addPayment({
      sender: funder.addr.toString(),
      receiver,
      amount: AlgoAmount.MicroAlgo(amount),
      signer: algosdk.makeBasicAccountTransactionSigner(funder),
      note: 'zs sponsor seed',
    })
    .send()
  return result.txIds[0]!
}

export const sponsorNewAccount = createServerFn({ method: 'POST' })
  .inputValidator(validateInput)
  .handler(async ({ data }): Promise<SponsorResult> => {
    const secret = process.env.TURNSTILE_SECRET
    const mnemonic = process.env.SPONSOR_FUNDER_MNEMONIC
    if (!secret || !mnemonic) {
      throw new Error(
        'sponsor faucet not configured — set TURNSTILE_SECRET and SPONSOR_FUNDER_MNEMONIC',
      )
    }
    const store = resolveSponsorStore()
    if (!store) {
      throw new Error(
        'sponsor faucet not configured — set a KV REST connection (e.g. UPSTASH_REDIS_REST_URL/TOKEN)',
      )
    }

    return executeSponsorGrant({
      store,
      cfg: resolveGateConfig(),
      ip: requestIp('sponsor'),
      input: data,
      verifyTurnstile: (token, ip) => verifyTurnstile(secret, token, ip),
      accountAlgoBalance: async (account) => {
        const info = await getAlgodClient()
          .accountInformation(account)
          .do()
          .catch(() => null)
        return info ? BigInt(info.amount) : null
      },
      fund: async (account, amount) => {
        const txid = await fundAccount(mnemonic, account, amount)
        return { txid, explorerUrl: explorerTxUrl(txid) }
      },
    })
  })
