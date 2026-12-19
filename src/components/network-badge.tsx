import { Badge } from '@/components/ui/badge'
import { resolveAlgodConfig } from '@/algorand/algod'
import { isStaticBuild } from '@/lib/build-target'
import { cn } from '@/lib/utils'

// VITE_ALGOD_NETWORK and VITE_ZS_STATIC_BUILD are build-time inlined, so
// resolve once at module scope.
const network = resolveAlgodConfig().network
const staticBuild = isStaticBuild()

/**
 * Which build the reader is looking at. The static IPFS bundle and the Vercel
 * MainNet deploy are otherwise indistinguishable, and that ambiguity has cost a
 * debugging session before — so the build target outranks the network here:
 * a static build reads IPFS on any network, and only a non-static MainNet build
 * falls back to BETA. Testers already know the product is pre-release; which of
 * the two live deployments they're on is the fact they lack.
 *
 * `label` opts out of all of that and pins the text. The marketing chrome passes
 * "BETA" because its badge answers a different question: it is a launch-stage
 * signal on a public surface, where "TESTNET" or "IPFS" from a preview build
 * would read as the product's status to someone who has never seen the app. The
 * deployment-identifying default is for in-app surfaces, which is where testers
 * actually need it.
 */
export function NetworkBadge({ className, label }: { className?: string; label?: string }) {
  const isMainnet = network === 'mainnet'
  const text = label ?? (staticBuild ? 'IPFS' : isMainnet ? 'BETA' : network.toUpperCase())
  return (
    <Badge
      variant="outline"
      className={cn(
        'border-(--zs-accent)/40 bg-(--zs-accent)/10 text-[0.625rem] tracking-wide text-(--zs-accent)',
        label || (isMainnet && !staticBuild) ? 'normal-case' : 'uppercase',
        className,
      )}
    >
      {text}
    </Badge>
  )
}
