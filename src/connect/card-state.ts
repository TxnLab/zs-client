/**
 * What state an origin's card account is in, as far as funding it goes.
 *
 * The app holds the card's key, so the card can be in any state the app chose
 * to put it in. Two of them mean the key about to be handed out no longer
 * controls the account, and money sent there would not be the app's to spend
 * with it.
 */
import type { AccountSnapshot } from './chain'

export type CardClass =
  /** Never funded, or closed out. */
  | 'empty'
  | 'live'
  /** Rekeyed to the user's own account: the kill switch a revoke throws. */
  | 'killed'
  /** Rekeyed to anything else. */
  | 'foreign'

export function classifyCard(card: AccountSnapshot, mainAddress: string): CardClass {
  if (card.authAddress !== null && card.authAddress !== card.address) {
    return card.authAddress === mainAddress ? 'killed' : 'foreign'
  }
  return card.balance === 0n ? 'empty' : 'live'
}

export function cardFundable(cardClass: CardClass): boolean {
  return cardClass === 'empty' || cardClass === 'live'
}
