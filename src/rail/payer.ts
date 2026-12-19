import { useSession } from '../auth/session-provider'
import { type Rail, useRail } from './rail'

/**
 * The account the unlocked passkey pays from, on its rail. A key unlocked with
 * no passkey matched to it is on Algorand: it can't have opted into Solana,
 * and the device's last choice is never a passkey's.
 */
export function usePayer(): { rail: Rail; address: string | null } {
  const { address, solanaAddress, credentialId } = useSession()
  const current = useRail()
  const rail = credentialId === null ? 'algorand' : current
  return { rail, address: rail === 'solana' ? solanaAddress : address }
}
