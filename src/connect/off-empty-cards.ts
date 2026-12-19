/**
 * The cards this device last read as switched off and empty, per network and
 * user account.
 *
 * Settings → App accounts (./ui/app-accounts-section) draws a row for a read
 * that failed, since a failed read cannot say the card is empty. On a device
 * that has used Connect for a while most records are of cards long switched
 * off and emptied, so offline, or on a node for another network, every one of
 * them drew its own error row. A card named here whose read fails is counted
 * in one line under the list instead.
 *
 * Only a card read as `off-empty`, never one that is empty and not switched
 * off: an approval can fund that one again, from this device or another, and
 * a row left out for it could be a row with the user's money behind it. A
 * tombstone is never deleted, and neither the popup nor a top-up sends money
 * to a card that has one, so what a switched-off card is counted without is
 * at most money the app or a stranger sent it since.
 *
 * It is a hint about what to draw and nothing else. No read is skipped for
 * it, a card it names still shows the moment a read says the card holds
 * something, and the account-move check (./move-gate) never looks at it.
 *
 * Kept in localStorage, with no copy in memory: where storage is refused
 * nothing is remembered, and every failed read draws its row as before.
 *
 * Nothing at module scope but functions, so a build without the Connect flag
 * drops all of it (./seed).
 */
import type { Network } from '../algorand/algod'
import type { RevokeRowState } from './revoke-plan'

/** What the list is kept in: localStorage, or a stand-in in tests. */
export interface OffEmptyCardStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

function storageKey(network: Network, mainAddress: string): string {
  return `zs-connect-off-empty-cards:${network}:${mainAddress}`
}

function defaultStorage(): OffEmptyCardStorage | null {
  try {
    return globalThis.localStorage ?? null
  } catch {
    return null
  }
}

// A JSON array of card addresses. A value in any other shape (another build's,
// a hand edit) reads as nothing remembered, never as a guess: remembering too
// little only draws a row.
function parse(raw: string | null): Set<string> {
  if (raw === null) return new Set()
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return new Set()
  }
  if (!Array.isArray(value) || !value.every((v) => typeof v === 'string')) return new Set()
  return new Set(value as string[])
}

/** The cards of `mainAddress` on `network` this device last read as switched off and empty. */
export function readOffEmptyCards(
  network: Network,
  mainAddress: string,
  storage: OffEmptyCardStorage | null = defaultStorage(),
): ReadonlySet<string> {
  if (storage === null) return new Set()
  try {
    return parse(storage.getItem(storageKey(network, mainAddress)))
  } catch {
    return new Set()
  }
}

/**
 * Records the state a read that succeeded gave the card: it joins the list as
 * `off-empty` and leaves it as anything else. Only ever called with a read
 * that succeeded, so the list is what the last such read said of each card.
 */
export function noteCardRead(
  network: Network,
  mainAddress: string,
  cardAddress: string,
  state: RevokeRowState,
  storage: OffEmptyCardStorage | null = defaultStorage(),
): void {
  if (storage === null) return
  const key = storageKey(network, mainAddress)
  const offEmpty = state === 'off-empty'
  try {
    // Read just before the write: another tab may have changed it.
    const cards = parse(storage.getItem(key))
    if (cards.has(cardAddress) === offEmpty) return
    if (offEmpty) cards.add(cardAddress)
    else cards.delete(cardAddress)
    storage.setItem(key, JSON.stringify([...cards]))
  } catch {
    // Storage refused: nothing is remembered, and a failed read draws its row.
  }
}
