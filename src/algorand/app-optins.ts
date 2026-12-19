/**
 * Counts the accounts currently opted in to the ZeroSignalEscrow app — the
 * closest on-chain proxy for "how many users does the network have".
 *
 * SUPERSEDED, and no longer called: the Users tile on `/dev/analytics` now
 * reads `./user-count.ts`, which answers the same question in one GraphQL
 * request instead of paginating the REST indexer. This module (and the
 * `./indexer.ts` client it depends on) is retained as the fallback path — it is
 * the only way to get the number on localnet, which has no GraphQL indexer.
 *
 * Every payer MUST opt in before they can transact: the local schema
 * (`algoBalance` / `openTickets` / the free-ticket quota) is allocated by
 * `depositMbr`, an `allowActions: ['OptIn','NoOp']` method, and registration
 * opts a freshly derived passkey account into the escrow app as part of setup.
 * So the opted-in account set ≈ the user set. Operators register through boxes,
 * not local state, and the app creator is not in this set either (verified
 * against the live indexer) — so neither inflates the count.
 *
 * Semantics: *currently* opted in. A payer who closes their deposit
 * (`closeDeposit`, a CloseOut) or migrates via the account sweep releases their
 * local state and stops being counted. This reads as "active accounts", not
 * "accounts ever created"; the lifetime figure would need a full app-call
 * transaction sweep, which is far heavier and deliberately out of scope.
 *
 * Algod cannot answer this at all (no enumerate-accounts-by-app endpoint), so
 * this is the app's only indexer-backed read. See `./indexer.ts`.
 */

import { getIndexerClient } from './indexer.ts'
import { resolveEscrowAppId } from './escrow-app-id.ts'

/** Indexer max page size for `/v2/accounts`. */
const PAGE_SIZE = 1000

// Backstop against an indexer that keeps handing back next-tokens: 25 pages is
// 25k accounts, orders of magnitude above the live population, and bounds the
// worst case to something a browser tab can absorb.
const MAX_PAGES = 25

export interface AppOptInCount {
  /** Accounts opted in to the escrow app as of `currentRound`. */
  count: number
  /** Round the indexer computed the last page against. */
  currentRound: bigint
  /** True when MAX_PAGES was hit — `count` is then a floor, not the total. */
  truncated: boolean
}

/**
 * Count accounts opted in to the escrow app resolved by `resolveEscrowAppId()`.
 *
 * `exclude('all')` drops assets / apps-local-state / created-* from every row:
 * we only need the row count, and the un-excluded shape is ~1KB per account.
 */
export async function countEscrowOptIns(): Promise<AppOptInCount> {
  const indexer = getIndexerClient()
  const appId = resolveEscrowAppId()

  let count = 0
  let currentRound = 0n
  let nextToken: string | undefined
  let pages = 0

  for (;;) {
    const req = indexer.searchAccounts().applicationID(appId).exclude('all').limit(PAGE_SIZE)
    if (nextToken) req.nextToken(nextToken)
    const res = await req.do()

    count += res.accounts.length
    currentRound = res.currentRound
    pages += 1

    // Termination is on an EMPTY page (or a missing token), never on a short
    // one: the indexer hands back a next-token even when the page it just
    // returned was well under `limit`, so "accounts.length < PAGE_SIZE means
    // done" silently drops every account past the first partial page.
    if (res.accounts.length === 0 || !res.nextToken) {
      return { count, currentRound, truncated: false }
    }
    if (pages >= MAX_PAGES) {
      return { count, currentRound, truncated: true }
    }
    nextToken = res.nextToken
  }
}
