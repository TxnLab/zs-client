import { useMemo } from 'react'
import { Star } from 'lucide-react'

import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { cn } from '@/lib/utils'
import { SORT_LATENCY, SORT_PRICE, SORT_THROUGHPUT } from '@txnlab/zs-proto/selection'

import type { RoutableNode } from '../../algorand/operators'
import { abbreviateAddress } from '../../lib/address'
import { type CatalogRow, useOperatorCatalog } from '../../operators/catalog'
import { OperatorAvatar } from '../../operators/operator-avatar'
import { NfdNameLink } from '../../operators/operator-nfd-label'
import {
  REQUIRE_TEE_SETTING_LABEL,
  type RoutingSort,
  setAllowStaging,
  setRequireTee,
  setUnifyEquivalentModels,
  setOnlyFavorites,
  setRoutingSort,
  toggleFavoriteOperator,
  useAllowStaging,
  useRequireTee,
  useUnifyEquivalentModels,
  useFavoriteOperators,
  useOnlyFavorites,
  useRoutingSort,
} from '../../operators/routing-prefs'
import { useOperatorNfd } from '../../operators/use-operator-nfd'
import { Fieldset, SettingRow } from './setting-row'

// "Balanced" is the empty-string sort (today's combined first-token ordering),
// but a Radix Select item can't carry an empty value — use a sentinel and map
// it back to '' on change.
const SORT_BALANCED = 'balanced'

const SORT_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: SORT_BALANCED, label: 'Balanced' },
  { value: SORT_PRICE, label: 'Cheapest' },
  { value: SORT_LATENCY, label: 'Fastest to first token' },
  { value: SORT_THROUGHPUT, label: 'Fastest streaming' },
]

// The catalog has one row per node (operator/node split); favorites are
// operator-level (the user favourites a provider, not one of its nodes), so
// collapse to one representative RoutableNode per operator id, id-ascending for
// a stable list.
function dedupeOperators(rows: CatalogRow[]): RoutableNode[] {
  const byId = new Map<bigint, RoutableNode>()
  for (const r of rows) {
    if (!byId.has(r.operator.id)) byId.set(r.operator.id, r.operator)
  }
  return [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

// One operator row in the favorites list — avatar + NFD name, profile-linked
// (falling back to the abbreviated owner address) + a star toggle. Mirrors the
// model-picker detail star (model-detail.tsx) so the two favourite affordances
// read the same. Unlike the picker's inline labels this keeps the silhouette
// for an avatar-less NFD: it's a vertical list, so a missing avatar would
// otherwise pull the whole row's text out of alignment.
function OperatorFavoriteRow({
  operator,
  favorited,
  onToggle,
}: {
  operator: RoutableNode
  favorited: boolean
  onToggle: () => void
}) {
  const nfd = useOperatorNfd(operator.nfdAppId, operator.ownerAddr)
  const name = nfd.data?.name ?? abbreviateAddress(operator.ownerAddr)
  return (
    <div className="flex items-center justify-between gap-3">
      <div className="flex min-w-0 items-center gap-2.5">
        <OperatorAvatar nfd={nfd.data} size={28} />
        <NfdNameLink
          nfd={nfd.data}
          fallback={name}
          className="truncate text-sm text-foreground"
          testId="settings-routing-favorite-name"
        />
      </div>
      <button
        type="button"
        aria-pressed={favorited}
        aria-label={`${favorited ? 'Unfavorite' : 'Favorite'} ${name}`}
        data-testid="settings-routing-favorite-toggle"
        data-operator-id={operator.id.toString()}
        data-favorited={favorited ? 'true' : 'false'}
        onClick={onToggle}
        className={cn(
          'inline-flex size-6 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-foreground/5 focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50',
          favorited ? 'text-primary' : 'text-muted-foreground hover:text-foreground',
        )}
      >
        <Star className={cn('size-4', favorited && 'fill-current')} aria-hidden="true" />
      </button>
    </div>
  )
}

// Settings → Model Routing. Two app-side, per-profile knobs that steer how the picker
// and the dispatch/failover path choose an operator for a model (the client
// adoption of the proxy's caller routing preferences):
//   - Optimize for: the sort axis (honoured in dispatch-candidates.ts).
//   - Favorite operators + Only use favorites: an operator allow/prefer list
//     (flows through selectTargets as only/order — see routing-prefs.ts).
export function RoutingSection() {
  const sort = useRoutingSort()
  const favorites = useFavoriteOperators()
  const onlyFavorites = useOnlyFavorites()
  const allowStaging = useAllowStaging()
  const requireTee = useRequireTee()
  const unifyEquivalentModels = useUnifyEquivalentModels()
  const { rows, hasResolvedOnce, isProbingOperators } = useOperatorCatalog()
  const operators = useMemo(() => dedupeOperators(rows), [rows])
  const hasFavorites = favorites.size > 0

  const onSortChange = (next: string) => {
    if (next === SORT_BALANCED) {
      setRoutingSort('')
      return
    }
    if (next === SORT_PRICE || next === SORT_LATENCY || next === SORT_THROUGHPUT) {
      setRoutingSort(next as RoutingSort)
    }
  }

  return (
    <section data-testid="settings-routing-section" className="flex flex-col gap-6">
      <Fieldset title="Routing of Models to Operators" aside="Stored only on this device">
        <SettingRow
          label="Optimize for"
          description="How to rank the operators that serve your model. Balanced weighs response speed and price together; the others bias toward one signal."
        >
          <Select value={sort === '' ? SORT_BALANCED : sort} onValueChange={onSortChange}>
            <SelectTrigger data-testid="settings-routing-sort-select" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {SORT_OPTIONS.map((o) => (
                <SelectItem key={o.value} value={o.value}>
                  {o.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </SettingRow>
      </Fieldset>

      <Fieldset title="Favorite operators">
        <SettingRow
          label="Only use favorites"
          inline
          labelFor="routing-only-favorites"
          description={
            hasFavorites
              ? "Restrict routing to your favorited operators. Models no favorite serves won't appear in the picker."
              : 'Favorite at least one operator below to enable this.'
          }
        >
          <Switch
            id="routing-only-favorites"
            data-testid="settings-routing-only-favorites"
            checked={onlyFavorites && hasFavorites}
            disabled={!hasFavorites}
            onCheckedChange={(v) => setOnlyFavorites(v)}
          />
        </SettingRow>

        {!hasResolvedOnce && operators.length === 0 ? (
          <p className="text-[12.5px] text-muted-foreground">Discovering operators…</p>
        ) : operators.length === 0 ? (
          <p className="text-[12.5px] text-muted-foreground">
            No operators discovered yet{isProbingOperators ? '…' : '.'}
          </p>
        ) : (
          <div className="flex max-h-64 flex-col gap-2.5 overflow-y-auto pr-1">
            {operators.map((op) => (
              <OperatorFavoriteRow
                key={op.id.toString()}
                operator={op}
                favorited={favorites.has(op.id)}
                onToggle={() => toggleFavoriteOperator(op.id)}
              />
            ))}
          </div>
        )}
      </Fieldset>

      <Fieldset title="Advanced">
        <SettingRow
          label="Allow staging nodes"
          inline
          labelFor="routing-allow-staging"
          description="Route to nodes an operator has flagged on-chain as staging — brought up for testing and normally held out of routing. Off by default; when on, staging nodes compete alongside production ones."
        >
          <Switch
            id="routing-allow-staging"
            data-testid="settings-routing-allow-staging"
            checked={allowStaging}
            onCheckedChange={(v) => setAllowStaging(v)}
          />
        </SettingRow>

        {/* Deliberately worded around the COST first. The gate is real — it
            drops every node this browser has not verified — and on today's
            fleet that is nearly all of them, so a description that led with the
            benefit would read as free and leave the user with an empty picker
            and no explanation. The second sentence is what the check actually
            establishes, stated at the strength the SDK verifier supports:
            hardware, guest image, and a release we published.

            It also names the CHEAPER alternative, because this switch is no
            longer the only way to get the constraint: the picker splits a model
            served by both kinds of node into two rows, and picking the badged one
            pins that selection alone. Without the clause this reads as
            all-or-nothing, and a user who wants one attested model pays for it
            with every other model in their picker. */}
        <SettingRow
          label={REQUIRE_TEE_SETTING_LABEL}
          inline
          labelFor="routing-require-tee"
          description="Route only to nodes this browser has verified are running published ZeroSignal software inside confidential hardware. Very few operators run in this mode today, so most models will disappear from the picker while this is on — or leave it off and pick a model's “attested” row in the picker to constrain just that one. Verification happens here, against Intel's certificate chain — an operator cannot claim it."
        >
          <Switch
            id="routing-require-tee"
            data-testid="settings-routing-require-tee"
            checked={requireTee}
            onCheckedChange={(v) => setRequireTee(v)}
          />
        </SettingRow>

        <SettingRow
          label="Combine equivalent models across providers"
          inline
          labelFor="routing-unify-equivalent-models"
          description="Show the same model as one entry even when providers spell it differently (e.g. “glm-5.2” and “zai-org/GLM-5.2”), and route across all of them using your Optimize for preference. Matched by weights digest, or by the declared HuggingFace source when no digest is published — never on a name guess."
        >
          <Switch
            id="routing-unify-equivalent-models"
            data-testid="settings-routing-unify-equivalent-models"
            checked={unifyEquivalentModels}
            onCheckedChange={(v) => setUnifyEquivalentModels(v)}
          />
        </SettingRow>
      </Fieldset>
    </section>
  )
}
