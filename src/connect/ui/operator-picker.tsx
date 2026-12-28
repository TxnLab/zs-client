// Whom an app's grant may pay: the operators to tick, for the approval popup
// and for Operators in Settings → App accounts. The rows are Settings → Model
// Routing's; ticking one here changes no favorite.

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react'

import { Checkbox } from '@/components/ui/checkbox'
import { MAX_GRANT_OPERATORS } from '@txnlab/zs-proto/grant'

import { discoveryState, subscribeDiscovery } from '../../operators/discovery'
import { OperatorRow } from '../../operators/operator-row'
import { useAllowStaging, useFavoriteOperators } from '../../operators/routing-prefs'
import {
  type OperatorChoice,
  type PickProblem,
  choiceNote,
  initialPick,
  operatorChoices,
  pickProblem,
  pickProblemCopy,
} from '../operator-choice'

export interface OperatorPick {
  choices: readonly OperatorChoice[]
  picked: ReadonlySet<bigint>
  toggle: (id: bigint) => void
  /** Why the pick can't be approved; null when it can, or while none can be made yet. */
  problem: PickProblem | null
  /** `loading`: the first operators are still being looked for. */
  status: 'loading' | 'ready' | 'none-found'
}

const NO_MODELS: readonly string[] = []

interface HeldPick {
  ids: ReadonlySet<bigint>
  /** What the grant paid when it was made, as text. */
  approved: string
  /** The user ticked or unticked something. */
  own: boolean
}

/**
 * The pick and its state. It starts on the defaults, and once a pick has been
 * on screen only the user changes it: discovery refreshes the list every
 * minute, and an operator ticked or unticked by a refresh would be approved,
 * or not, without having been seen. Until the user does, a grant read again
 * with other operators on it starts the pick over. `approved` null: the grant
 * has not been read yet.
 */
export function useOperatorPick(
  approved: readonly bigint[] | null,
  models: readonly string[] = NO_MODELS,
): OperatorPick {
  const { snapshot, settled } = useSyncExternalStore(
    subscribeDiscovery,
    discoveryState,
    discoveryState,
  )
  const favorites = useFavoriteOperators()
  const allowStaging = useAllowStaging()
  const [last, setLast] = useState<HeldPick | null>(null)
  const paysNow = (approved ?? []).join()
  const held = last !== null && (last.own || last.approved === paysNow) ? last.ids : null
  const choices = useMemo(
    () =>
      operatorChoices({
        operators: snapshot?.operators ?? [],
        models,
        favorites,
        keep: [...(approved ?? []), ...(held ?? [])],
        allowStaging,
        nowMs: Date.now(),
      }),
    [snapshot, models, favorites, approved, held, allowStaging],
  )
  const picked = useMemo(
    () => held ?? initialPick(choices, favorites, approved ?? []),
    [held, choices, favorites, approved],
  )
  const toggle = useCallback(
    (id: bigint) => {
      const next = new Set(picked)
      if (!next.delete(id)) next.add(id)
      setLast({ ids: next, approved: paysNow, own: true })
    },
    [picked, paysNow],
  )
  // Discovery lists the fleet before it has asked any node, and only the saved
  // catalog says then who was up lately. That is no basis for a new grant's
  // pick, which would be held to an operator that has since gone, without one
  // that has come back. A grant's own pick doesn't rest on it, but one the
  // catalog doesn't cover would be called not active by a guess. A staging node
  // the user hasn't allowed is never asked, so it is not waited for.
  const awaited = (snapshot?.operators ?? []).filter((op) => allowStaging || !op.staging)
  const asked = awaited.some((op) => op.lastRefreshAt !== undefined)
  const unknown = !asked && (approved?.length === 0 || choices.some((c) => !c.active))
  let status: OperatorPick['status'] = 'ready'
  if (approved === null || (unknown && !(settled && awaited.length === 0))) {
    status = 'loading'
  } else if (choices.length === 0) status = 'none-found'
  const shown = status === 'ready' && held === null && picked.size > 0
  useEffect(() => {
    if (shown) setLast({ ids: picked, approved: paysNow, own: false })
  }, [shown, picked, paysNow])
  return {
    choices,
    picked,
    toggle,
    problem: status === 'ready' ? pickProblem(choices, picked) : null,
    status,
  }
}

export function OperatorPicker({
  pick,
  models = NO_MODELS,
  disabled,
  headingId,
}: {
  pick: OperatorPick
  models?: readonly string[]
  disabled: boolean
  /** The id of the text that names the list. */
  headingId: string
}) {
  const { choices, picked, toggle, problem, status } = pick
  const full = picked.size >= MAX_GRANT_OPERATORS
  if (status !== 'ready') {
    return (
      <p role="status" className="text-muted-foreground text-[12.5px]">
        {status === 'loading'
          ? 'Looking for operators…'
          : 'No operator is answering now. This list fills in when one does.'}
      </p>
    )
  }
  return (
    <div className="flex flex-col gap-2.5">
      <div
        role="group"
        aria-labelledby={headingId}
        className="flex max-h-56 flex-col gap-2.5 overflow-y-auto pr-1"
      >
        {choices.map((c) => {
          const on = picked.has(c.id)
          return (
            <OperatorRow
              key={c.id.toString()}
              nfdAppId={c.nfdAppId}
              ownerAddr={c.ownerAddr}
              fallback={c.ownerAddr === '' ? `Operator ${c.id}` : undefined}
              note={choiceNote(c)}
            >
              {(name) => (
                <Checkbox
                  checked={on}
                  disabled={disabled || (!on && full)}
                  aria-label={`Can be paid: ${name}`}
                  data-operator-id={c.id.toString()}
                  onCheckedChange={() => toggle(c.id)}
                />
              )}
            </OperatorRow>
          )
        })}
      </div>
      {/* Always here, so that a reader hears what a tick turns wrong: one that
          is hidden while empty is not. The margin takes back the gap it adds. */}
      <p role="status" className="text-destructive text-[12.5px] leading-4.5 empty:-mt-2.5">
        {problem !== null ? pickProblemCopy(problem, models) : null}
      </p>
      {problem === null && full && choices.length > picked.size ? (
        <p className="text-muted-foreground text-[12.5px] leading-4.5">
          {MAX_GRANT_OPERATORS} is the most. Untick one to pick another.
        </p>
      ) : null}
    </div>
  )
}
