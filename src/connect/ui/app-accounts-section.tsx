// Settings → App accounts: the apps this account connected and the grants the
// user made for agents of their own, what each can still spend, and the switch
// that turns one off and brings the rest back. Under them, the accounts an
// earlier version gave apps, while any holds something. Loaded lazily behind the literal VITE_ZS_CONNECT flag
// (settings-modal), so a build without it carries none of this.

import { resolveAlgodConfig } from '../../algorand/algod'
import { useSession } from '../../auth/session-provider'
import { getRail } from '../../rail/rail'
import { GrantList } from './grant-list'
import { OldAccountList } from './old-account-list'

const NOTE = 'text-[12.5px] leading-[1.55] text-muted-foreground'

export function AppAccountsSection() {
  const { client, address, credentialId, sign } = useSession()
  if (!client || !address || !credentialId) return null
  if (getRail(credentialId) !== 'algorand') {
    return (
      <section data-testid="settings-app-accounts-section" className="flex flex-col gap-6">
        <p className={NOTE}>
          This passkey pays on Solana. Apps and grants need an account that pays on Algorand.
        </p>
      </section>
    )
  }
  const { network } = resolveAlgodConfig()
  const props = { client, sign, mainAddress: address, credentialId, network }
  return (
    <section data-testid="settings-app-accounts-section" className="flex flex-col gap-6">
      <p className={NOTE}>
        Apps and agents that can pay for AI requests with money you set aside for them. Each can
        spend its own amount and nothing else, and can’t take the money out.
      </p>
      <GrantList {...props} />
      <OldAccountList {...props} />
    </section>
  )
}
