/**
 * The rail switch in Settings → Account. Every passkey pays on Algorand until
 * it opts into Solana there or through an invite link. Both accounts come from
 * the one passkey, so a switch moves no funds and no chats; it picks which
 * balance pays.
 */

import { useSession } from '../auth/session-provider'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { getRail, paysOnAlgorand, type Rail, setRail } from './rail'
import { resolveAlgodConfig } from '../algorand/algod'

/**
 * Moves the unlocked passkey to a rail. A saved model selection names an
 * operator by id, and ids are counters on both chains, so a pin made on one
 * rail would route to an unrelated node on the other: a switch drops it, and
 * the cold-start pick chooses again from the new rail's catalog.
 */
export function useSwitchRail(): (rail: Rail) => void {
  const { credentialId, setSelectedModel, provisionAlgorand } = useSession()
  return (rail) => {
    const before = getRail(credentialId)
    const wasOnAlgorand = paysOnAlgorand(credentialId)
    setRail(rail, credentialId)
    if (before !== rail) void setSelectedModel({ operatorId: null, modelId: null })
    // The unlock skipped the Algorand account's setup for a passkey on
    // Solana, so switching to Algorand is what sets it up.
    if (rail === 'algorand' && !wasOnAlgorand) {
      provisionAlgorand().catch((err: unknown) =>
        console.warn(
          `[zs/funding] Algorand setup after choosing Algorand failed: ${err instanceof Error ? err.message : String(err)}`,
        ),
      )
    }
  }
}

/** Whether the Solana rail pays in test money: everywhere but a local validator. */
export function solanaIsTestMoney(): boolean {
  return resolveAlgodConfig().network !== 'localnet'
}

/**
 * The rail's name as the app shows it, with the network this build pays on.
 * Mainnet goes unnamed: it is the real-money default.
 */
export function railLabel(rail: Rail): string {
  const net = resolveAlgodConfig().network
  if (rail === 'algorand') return net === 'mainnet' ? 'Algorand' : `Algorand ${net}`
  return `Solana ${net === 'localnet' ? 'localnet' : 'devnet'}`
}

export function railChoiceDescription(): string {
  const both =
    'Your passkey holds an account on each network, and your recovery phrase restores both. Chats and settings are shared; each network has its own balance.'
  if (!solanaIsTestMoney()) return both
  return `${both} Solana devnet is for trying ZeroSignal on Solana: it pays in test USDC from Circle’s faucet, which has no value.`
}

/**
 * Marks a Solana balance or cost shown in dollars. Faucet USDC renders exactly
 * like real USDC, and on zerosignal.ai the two sit one Settings switch apart,
 * so without this a test balance reads as money the user holds.
 */
export function TestMoneyTag({ className, ...rest }: React.ComponentProps<'span'>) {
  return (
    <span className={cn('font-medium text-amber-700 dark:text-amber-300', className)} {...rest}>
      test money
    </span>
  )
}

export function RailChoiceButtons({
  current,
  onChoose,
  testIdPrefix,
}: {
  current: Rail
  onChoose: (rail: Rail) => void
  testIdPrefix: string
}) {
  return (
    <div className="flex flex-wrap gap-2">
      {(['algorand', 'solana'] as const).map((rail) => (
        <Button
          key={rail}
          type="button"
          size="sm"
          variant={current === rail ? 'default' : 'outline'}
          aria-pressed={current === rail}
          onClick={() => onChoose(rail)}
          data-testid={`${testIdPrefix}-${rail}`}
        >
          {railLabel(rail)}
          {rail === 'solana' && solanaIsTestMoney() ? (
            <span className="text-xs font-normal opacity-80">· test money</span>
          ) : null}
        </Button>
      ))}
    </div>
  )
}
