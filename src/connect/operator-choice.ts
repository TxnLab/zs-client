/**
 * The operators a user can pick for a site's grant, and which start ticked.
 *
 * Pure, over the catalog's operators (../operators/discovery). A grant is held
 * to the list by the contract, so what is picked here is who can be paid.
 */
import { type Operator, aggregateModelGroups, payableOperators } from '@txnlab/zerosignal'
import { MAX_GRANT_OPERATORS } from '@txnlab/zs-proto/grant'

import { reachabilityOf } from '../operators/catalog-rows'

export interface OperatorChoice {
  id: bigint
  /** Empty for one the catalog no longer lists. */
  ownerAddr: string
  nfdAppId: bigint
  /** A node of its answers now, and serves a model a grant can pay for. */
  active: boolean
  /** Serves one of the models the app named; true when it named none. */
  serves: boolean
}

export interface ChoiceInputs {
  /** Every node in the catalog. */
  operators: readonly Operator[]
  /** The models the app named; none when any will do. */
  models: readonly string[]
  /** The user's favorites, in the order they were added. */
  favorites: ReadonlySet<bigint>
  /**
   * Listed whether or not they are active: the operators the site's grant pays
   * now, and the ones the user has ticked.
   */
  keep: Iterable<bigint>
  allowStaging: boolean
  nowMs: number
}

/** The ids `models` are served under, other spellings of the same model included. */
function spellings(nodes: readonly Operator[], models: readonly string[]): Set<string> {
  const wanted = new Set(models)
  for (const group of aggregateModelGroups(nodes, () => true)) {
    if (group.members.some((id) => wanted.has(id))) group.members.forEach((id) => wanted.add(id))
  }
  return wanted
}

/**
 * The operators to offer: every active one, and `keep`. Approving sends every
 * tick, so one whose nodes stop answering stays listed: off the list it could
 * be neither seen nor unticked. Favorites first, then by how many requests they
 * have been paid for.
 */
export function operatorChoices(i: ChoiceInputs): OperatorChoice[] {
  const nodes = payableOperators('algorand', i.operators, null).filter(
    (op) => (i.allowStaging || !op.staging) && reachabilityOf(op, i.nowMs) === 'ok',
  )
  const wanted = i.models.length > 0 ? spellings(nodes, i.models) : null
  const settled = new Map<bigint, number>()
  const byId = new Map<bigint, OperatorChoice>()
  for (const op of nodes) {
    const id = BigInt(op.id)
    settled.set(id, (settled.get(id) ?? 0) + (op.metrics.ticketsSettled ?? 0))
    const serves = wanted === null || op.models.some((m) => wanted.has(m))
    const seen = byId.get(id)
    if (seen !== undefined) seen.serves ||= serves
    else {
      const { ownerAddr } = op
      byId.set(id, { id, ownerAddr, nfdAppId: BigInt(op.nfdAppId ?? 0), active: true, serves })
    }
  }
  for (const id of i.keep) {
    if (byId.has(id)) continue
    const op = i.operators.find((o) => BigInt(o.id) === id)
    byId.set(id, {
      id,
      ownerAddr: op?.ownerAddr ?? '',
      nfdAppId: BigInt(op?.nfdAppId ?? 0),
      active: false,
      serves: wanted === null,
    })
  }
  const rank = (c: OperatorChoice) => (i.favorites.has(c.id) ? 1 : 0)
  return [...byId.values()].sort(
    (a, b) =>
      rank(b) - rank(a) ||
      (settled.get(b.id) ?? 0) - (settled.get(a.id) ?? 0) ||
      (a.id < b.id ? -1 : 1),
  )
}

/**
 * Which start ticked: the ones the grant pays when there is one; else the
 * user's favorites that are active; else, with no favorites set, the active
 * ones, those that serve a model the app named first. Never more than a grant
 * can name. With favorites set and none of them active, none: the user keeps
 * that list to say whom to pay, so another is theirs to choose.
 */
export function initialPick(
  choices: readonly OperatorChoice[],
  favorites: ReadonlySet<bigint>,
  approved: readonly bigint[],
): Set<bigint> {
  if (approved.length > 0) return new Set(approved)
  const active = new Set(choices.filter((c) => c.active).map((c) => c.id))
  const from =
    favorites.size > 0
      ? [...favorites].filter((id) => active.has(id))
      : [...choices]
          .filter((c) => c.active)
          .sort((a, b) => Number(b.serves) - Number(a.serves))
          .map((c) => c.id)
  return new Set(from.slice(0, MAX_GRANT_OPERATORS))
}

export type PickProblem =
  /** At least one has to be ticked: the contract reads none as any. */
  | 'none'
  | 'too-many'
  /** The app named models, and no ticked operator serves one. */
  | 'serves-none'

export function pickProblem(
  choices: readonly OperatorChoice[],
  picked: ReadonlySet<bigint>,
): PickProblem | null {
  if (picked.size === 0) return 'none'
  if (picked.size > MAX_GRANT_OPERATORS) return 'too-many'
  return choices.some((c) => picked.has(c.id) && c.serves) ? null : 'serves-none'
}

/** `models` as a sentence names them: up to three, then how many more. */
function named(models: readonly string[]): string {
  if (models.length === 1) return models[0]
  if (models.length <= 3) return `${models.slice(0, -1).join(', ')} or ${models.at(-1)}`
  return `${models.slice(0, 3).join(', ')} or ${models.length - 3} more`
}

export function pickProblemCopy(problem: PickProblem, models: readonly string[]): string {
  switch (problem) {
    case 'none':
      return 'Pick at least one operator.'
    case 'too-many':
      return `Pick at most ${MAX_GRANT_OPERATORS} operators.`
    case 'serves-none':
      return `This app needs ${named(models)}. Pick an operator that serves it.`
  }
}

/** The small print under a row's name. */
export function choiceNote(c: OperatorChoice): string | null {
  if (!c.active) return 'Not active now'
  return c.serves ? null : 'Doesn’t serve the models this app needs'
}
