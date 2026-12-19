/**
 * Signs as an origin's card through the session worker, so the popup can set
 * the card's account up (its opt-ins and pool deposit) in the same group that
 * funds it, without holding the card's seed.
 */
import type { Signer } from '../auth/sign-submit'

export interface CardSignClient {
  connectSign(origin: string, generation: number, message: Uint8Array): Promise<Uint8Array>
}

export function cardSigner(client: CardSignClient, origin: string, generation: number): Signer {
  return { sign: (message) => client.connectSign(origin, generation, message) }
}
