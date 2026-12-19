/**
 * The Solana half of an account move: everything the source payer holds on
 * the Solana rail goes to the destination's Solana account, as
 * account-sweep.ts moves the Algorand account.
 *
 * Unlike Algorand's, this can't be one atomic group. In order, each its own
 * transaction from the source: the tickets whose time is up are ended
 * (SolanaWallet.recoverTicket, whose refunds land in the source's token
 * account), the rent pool closes (SolanaRentPool.close), and one transaction
 * moves the USDC into the destination's token account, closes the source's,
 * and sends the SOL, which leaves the source empty. Each step leaves what it
 * moved in the source, where the next attempt finds it, until the last one.
 *
 * What would lose money, or make a transaction the cluster refuses, is
 * refused before anything is signed:
 *  - a ticket still running, or frozen for the admin: its refund goes to the
 *    source's token account, and to the treasury once that is closed;
 *  - a frozen token account, which can neither send nor close;
 *  - too little SOL for a step: each fee is taken first, and the source must
 *    then hold nothing or stay rent-exempt, before what the step returns.
 */

import {
  type Network as ZsNetwork,
  type SolanaPayerTicket,
  type SolanaSigner,
  SolanaRentPool,
  SolanaWallet,
  confirmSignature,
  fetchSolanaPayerTickets,
  readSolanaRentPool,
  txErrorName,
} from '@txnlab/zerosignal'
import {
  associatedTokenAddress,
  closeAccount,
  compileMessage,
  createAssociatedTokenAccountIdempotent,
  encodeTransaction,
  newTransaction,
  signTransactionWith,
  systemTransfer,
  transferChecked,
  type Instruction,
} from '@txnlab/zs-proto/solana'
import {
  Deployment,
  TOKEN_FROZEN,
  classify,
  decodeTokenAccount,
} from '@txnlab/zs-proto/solana/zsescrow'

import { solanaNetwork } from '../rail/rail.ts'
import { solanaProgramConfig, solanaReader } from '../rail/solana-reader.ts'

// A one-signature transaction's fee on every cluster today; the SDK's rent
// pool plans with the same figure.
export const SOLANA_SIGNATURE_FEE = 5_000n
// An SPL token account's size, whose rent the destination's token account
// costs the source when this move creates it.
const TOKEN_ACCOUNT_SIZE = 165
// The SDK reconciler's pad on a ticket's deadline, since the program reads
// the cluster's clock; recoverTicket applies it too.
const DEADLINE_SKEW_MS = 15_000

export interface SolanaAccountState {
  address: string
  lamports: bigint
  mint: string
  decimals: number
  /**
   * The source's USDC token account: `lamports` is its rent, which closing it
   * returns, and `closable` is false when another key holds its close
   * authority, so the move leaves it open.
   */
  usdc: { exists: boolean; frozen: boolean; closable: boolean; amount: bigint; lamports: bigint }
  pool: { exists: boolean; lamports: bigint; openTickets: bigint }
  /**
   * The source's open tickets by what can end them now: the move ends the
   * endable ones itself; the rest must close on their own, or by the admin.
   */
  tickets: { endable: SolanaPayerTicket[]; running: number; frozen: number }
  /** The rent a new token account costs, and the least a plain account must hold. */
  tokenAccountRent: bigint
  accountRent: bigint
}

export async function readSolanaAccount(
  address: string,
  network: ZsNetwork = solanaNetwork(),
  now: () => number = Date.now,
): Promise<SolanaAccountState> {
  const { rpc, program } = solanaReader(network)
  const config = await solanaProgramConfig(network)
  const d = new Deployment(program, config.usdcMint)
  const o = { commitment: 'confirmed' as const }
  const [lamports, token, pool, tokenAccountRent, accountRent] = await Promise.all([
    rpc.getBalance(address, o),
    rpc.getAccountInfo(d.tokenAccount(address), o),
    readSolanaRentPool(rpc, d, address),
    rpc.getMinimumBalanceForRentExemption(TOKEN_ACCOUNT_SIZE, o),
    rpc.getMinimumBalanceForRentExemption(0, o),
  ])
  let usdc: SolanaAccountState['usdc'] = {
    exists: false,
    frozen: false,
    closable: true,
    amount: 0n,
    lamports: 0n,
  }
  if (token !== null) {
    const t = decodeTokenAccount(token.data)
    usdc = {
      exists: true,
      frozen: t.state === TOKEN_FROZEN,
      closable: t.closeAuthority === null || t.closeAuthority === address,
      amount: t.amount,
      lamports: token.lamports,
    }
  }
  const tickets: SolanaAccountState['tickets'] = { endable: [], running: 0, frozen: 0 }
  if (pool.openTickets > 0n) {
    const found = await fetchSolanaPayerTickets(rpc, d, address)
    const at = new Date(now() - DEADLINE_SKEW_MS)
    for (const t of found.tickets) {
      const v = classify(t.ticket, at)
      if (v === 'refundInactive' || v === 'settleLapsed') tickets.endable.push(t)
      else if (v === 'arbitrate') tickets.frozen++
      else tickets.running++
    }
    // The pool counts a ticket this read couldn't place; it still holds the
    // close, so count it as running.
    const placed = BigInt(found.tickets.length)
    if (pool.openTickets > placed) tickets.running += Number(pool.openTickets - placed)
  }
  return {
    address,
    lamports,
    mint: config.usdcMint,
    decimals: config.usdcDecimals,
    usdc,
    pool: { exists: pool.exists, lamports: pool.lamports, openTickets: pool.openTickets },
    tickets,
    tokenAccountRent,
    accountRent,
  }
}

/**
 * Nothing worth a move: no token account, no rent pool, and SOL too little to
 * pay the fee and still open the destination's account, which stays behind.
 */
export function solanaAccountEmpty(s: SolanaAccountState): boolean {
  return !s.usdc.exists && !s.pool.exists && s.lamports < SOLANA_SIGNATURE_FEE + s.accountRent
}

export type SolanaSweepBlocker = 'tickets-running' | 'tickets-frozen' | 'frozen' | 'no-sol'

/** Why the move can't take this account now, or null when it can. */
export function solanaSweepBlocker(s: SolanaAccountState): SolanaSweepBlocker | null {
  // Dust the move leaves behind holds nothing up: the preview doesn't show
  // the account, so a block here would be one nobody is told about.
  if (solanaAccountEmpty(s)) return null
  if (s.tickets.frozen > 0) return 'tickets-frozen'
  if (s.tickets.running > 0) return 'tickets-running'
  if (s.usdc.frozen) return 'frozen'
  return solanaFeesCovered(s) ? null : 'no-sol'
}

// Walks the source's balance through each transaction it pays for. The
// runtime takes the fee before anything runs and refuses a payer left
// neither empty nor rent-exempt, so what a step returns (an ended ticket's
// rent goes to the pool, the pool's close and the token account's close to
// the source) never pays for that step.
function solanaFeesCovered(s: SolanaAccountState): boolean {
  let bal = s.lamports
  const pay = () => {
    if (bal < SOLANA_SIGNATURE_FEE) return false
    bal -= SOLANA_SIGNATURE_FEE
    return bal === 0n || bal >= s.accountRent
  }
  for (let i = 0; i < s.tickets.endable.length; i++) if (!pay()) return false
  if (s.pool.exists) {
    if (!pay()) return false
    bal += s.pool.lamports
  }
  if (!s.usdc.exists && bal === 0n) return true
  if (!pay()) return false
  // The destination's token account is created before the source's closes.
  if (s.usdc.exists && s.usdc.amount > 0n && bal < s.tokenAccountRent) return false
  // With no token account to close, all that is left is sent, and must open
  // the destination's account.
  return s.usdc.exists || bal === 0n || bal >= s.accountRent
}

/**
 * The move's last transaction, from the source's balance once its tickets and
 * pool are closed. The source ends at zero lamports.
 */
export function planSolanaMove(
  s: SolanaAccountState,
  balance: bigint,
  destination: string,
  destinationTokenAccountExists: boolean,
): { instructions: Instruction[]; solSent: bigint } {
  const ata = (owner: string) => associatedTokenAddress(owner, s.mint)[0]
  const ixs: Instruction[] = []
  let rest = balance - SOLANA_SIGNATURE_FEE
  if (s.usdc.exists && s.usdc.amount > 0n) {
    ixs.push(createAssociatedTokenAccountIdempotent(s.address, destination, s.mint))
    if (!destinationTokenAccountExists) rest -= s.tokenAccountRent
    ixs.push(
      transferChecked(
        ata(s.address),
        s.mint,
        ata(destination),
        s.address,
        s.usdc.amount,
        s.decimals,
      ),
    )
  }
  if (s.usdc.exists && s.usdc.closable) {
    ixs.push(closeAccount(ata(s.address), s.address, s.address))
    rest += s.usdc.lamports
  }
  if (rest > 0n) ixs.push(systemTransfer(s.address, destination, rest))
  return { instructions: ixs, solSent: rest > 0n ? rest : 0n }
}

export interface SolanaSweepResult {
  usdcMoved: bigint
  solSent: bigint
  ticketsEnded: number
  poolClosed: boolean
  signatures: string[]
}

export class SolanaSweepBlockedError extends Error {
  override readonly name = 'SolanaSweepBlockedError'
  constructor(readonly blocker: SolanaSweepBlocker) {
    super(`solana move: ${blocker}`)
  }
}

/**
 * A move that stopped after sending something: `final` says the last
 * transaction, the one that moves the funds to the destination, was sent and
 * may have landed; before it, everything is still in the source.
 */
export class SolanaSweepIncompleteError extends Error {
  override readonly name = 'SolanaSweepIncompleteError'
  constructor(
    readonly final: boolean,
    readonly signatures: string[],
    cause: unknown,
  ) {
    super(`solana move: ${cause instanceof Error ? cause.message : String(cause)}`, { cause })
  }
}

export async function sweepSolanaAccount(o: {
  source: string
  sourceSigner: SolanaSigner
  destination: string
  network?: ZsNetwork
  signal?: AbortSignal
}): Promise<SolanaSweepResult> {
  const network = o.network ?? solanaNetwork()
  const { rpc, program } = solanaReader(network)
  // Read again here, not from the preview: a ticket may have opened since.
  const s = await readSolanaAccount(o.source, network)
  if (solanaAccountEmpty(s)) {
    return { usdcMoved: 0n, solSent: 0n, ticketsEnded: 0, poolClosed: false, signatures: [] }
  }
  const blocker = solanaSweepBlocker(s)
  if (blocker) throw new SolanaSweepBlockedError(blocker)
  const signatures: string[] = []
  let final = false
  const c = { commitment: 'confirmed' as const, signal: o.signal }
  try {
    if (s.tickets.endable.length > 0) {
      const wallet = await SolanaWallet.create(
        { rpc, deployment: new Deployment(program, s.mint), signer: o.sourceSigner },
        o.signal,
      )
      for (const t of s.tickets.endable) {
        const r = await wallet.recoverTicket(t.operatorId, t.nodeId, t.ticket.ticketId, o.signal)
        if (r.signature) signatures.push(r.signature)
      }
    }
    // Read once more: what the endings refunded is in the token account now,
    // and a ticket the node ended first was another call's.
    const now = s.tickets.endable.length > 0 ? await readSolanaAccount(o.source, network) : s
    const again = solanaSweepBlocker(now)
    if (again) throw new SolanaSweepBlockedError(again)
    if (now.pool.exists) {
      const pool = new SolanaRentPool({
        rpc,
        deployment: new Deployment(program, now.mint),
        signer: o.sourceSigner,
      })
      signatures.push((await pool.close(o.signal)).signature)
    }
    const [balance, destToken] = await Promise.all([
      rpc.getBalance(o.source, c),
      rpc.getAccountInfo(associatedTokenAddress(o.destination, now.mint)[0], c),
    ])
    const plan = planSolanaMove(now, balance, o.destination, destToken !== null)
    if (plan.instructions.length > 0) {
      const bh = await rpc.getLatestBlockhash(c)
      const tx = newTransaction(compileMessage(o.source, bh.blockhash, plan.instructions, 'legacy'))
      await signTransactionWith(tx, o.source, o.sourceSigner)
      const signature = await rpc.sendTransaction(encodeTransaction(tx), {
        preflightCommitment: 'confirmed',
        signal: o.signal,
      })
      final = true
      signatures.push(signature)
      const r = await confirmSignature(rpc, signature, bh.lastValidBlockHeight, 'confirmed', {
        signal: o.signal,
      })
      if (r.err !== null) {
        // It landed and failed, so nothing it carried moved.
        final = false
        throw new Error(`${signature} failed: ${txErrorName(r.err)}`)
      }
    }
    return {
      usdcMoved: now.usdc.exists ? now.usdc.amount : 0n,
      solSent: plan.solSent,
      ticketsEnded: s.tickets.endable.length,
      poolClosed: now.pool.exists,
      signatures,
    }
  } catch (err) {
    if (err instanceof SolanaSweepBlockedError || signatures.length === 0) throw err
    throw new SolanaSweepIncompleteError(final, signatures, err)
  }
}
