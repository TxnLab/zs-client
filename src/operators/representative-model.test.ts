import { describe, expect, it, vi } from 'vitest'

// Pin text-general's env representative so step 1 (exact match) is exercisable;
// every other route stays env-null (the default deploy). Only ROUTE_BINDINGS is
// overridden — Route/ROUTES and the family predicates keep their real behavior.
vi.mock('../router/config/routes.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../router/config/routes.ts')>()
  return {
    ...actual,
    ROUTE_BINDINGS: {
      ...actual.ROUTE_BINDINGS,
      'text-general': {
        ...actual.ROUTE_BINDINGS['text-general'],
        representativeModelId: 'pinned-general',
      },
    },
  }
})

import { resolveRepresentativeRow } from './representative-model.ts'
import type { UniqueModelRow } from './catalog.ts'
import type { ZsBuiltinToolEntry, ModelInfo } from '../stream/operator-details.ts'

// Minimal row: a model id + a ModelInfo (text-output by default). The helper only
// reads `modelId` and `defaultModelInfo`, so a partial row cast is sufficient.
let opCounter = 1
function row(
  modelId: string,
  info: Partial<ModelInfo> = {},
  defaultBuiltinTools: readonly ZsBuiltinToolEntry[] = [],
): UniqueModelRow {
  const defaultModelInfo: ModelInfo = {
    inputModalities: ['text'],
    outputModalities: ['text'],
    ...info,
  }
  const id = BigInt(opCounter++)
  return {
    modelId,
    defaultOperator: { id, nodeId: `n${id}`, baseUrl: `http://op${id}.example` },
    defaultModelInfo,
    defaultBuiltinTools,
    defaultReachability: 'ok',
    servingOperators: [
      {
        operator: { id, nodeId: `n${id}`, baseUrl: `http://op${id}.example` },
        modelInfo: defaultModelInfo,
        reachability: 'ok',
      },
    ],
    weightsMismatch: false,
  } as unknown as UniqueModelRow
}

// Mirror the real affordability rule: free at $0 means no token input price and no
// image rate (a paid image model is token-free but carries an image rate, so it is
// NOT free-at-$0).
const freeAtZero = (info: ModelInfo | null | undefined): boolean =>
  !info?.inputUsdPer1m && !info?.imageRateMicroUsdc

// Mirrors `useAffordability().isFree` exactly: zero-cost means both token rates
// are EXACTLY 0 and there is no per-image rate. Undeclared (undefined) rates are
// NOT free — the price is simply unknown, and we never exclude a model whose
// price we can't see. A paid IMAGE model (token-free, image-priced) is not free.
const isFree = (info: ModelInfo | null | undefined): boolean =>
  info != null && info.inputUsdPer1m === 0 && info.outputUsdPer1m === 0 && !info.imageRateMicroUsdc

/**
 * Build the affordability slice the helper reads. `funded` defaults to the
 * complement of `freeOnly`; pass it explicitly (both false) for the
 * balance-still-loading case, where neither restriction applies.
 */
function afford(opts: {
  isAffordable: (
    info: ModelInfo | null | undefined,
    builtinTools?: readonly ZsBuiltinToolEntry[],
  ) => boolean
  freeOnly: boolean
  funded?: boolean
}) {
  return {
    isAffordable: opts.isAffordable,
    freeOnly: opts.freeOnly,
    funded: opts.funded ?? !opts.freeOnly,
    isFree,
  }
}

const paidInfo: Partial<ModelInfo> = { inputUsdPer1m: 3, outputUsdPer1m: 15 }
const cheaperPaidInfo: Partial<ModelInfo> = { inputUsdPer1m: 1, outputUsdPer1m: 5 }
// Rates declared as exactly 0 — what a genuinely free model advertises. Leaving
// them undefined would mean "price unknown", which is NOT free.
const freeInfo: Partial<ModelInfo> = { inputUsdPer1m: 0, outputUsdPer1m: 0 }
// An operator-advertised in-loop image tool — what makes a token-free model
// cost money to run once the Settings image budget is on.
const imageGenTool: ZsBuiltinToolEntry = { type: 'zs_image_generation' }
const imageInfo: Partial<ModelInfo> = {
  outputModalities: ['image'],
  imageRateMicroUsdc: 100_000,
  servesImageGen: true,
}

describe('resolveRepresentativeRow', () => {
  describe('step 1 — env exact match', () => {
    it('returns the pinned row (exactMatch) before any affordability/family logic', () => {
      const rows = [row('free-text', freeInfo), row('pinned-general', paidInfo)]
      // Even a $0 user who could not afford the pinned (paid) model gets it —
      // the operator-asserted env pin is trusted, unchanged from the resolver.
      const pick = resolveRepresentativeRow(
        'text-general',
        rows,
        afford({
          isAffordable: freeAtZero,
          freeOnly: true,
        }),
      )
      expect(pick).not.toBeNull()
      expect(pick!.row.modelId).toBe('pinned-general')
      expect(pick!.exactMatch).toBe(true)
    })

    it('falls through to the family fallback when the pinned id is absent from the catalog', () => {
      const rows = [row('free-text', freeInfo), row('paid-text', paidInfo)]
      const pick = resolveRepresentativeRow(
        'text-general',
        rows,
        afford({
          isAffordable: freeAtZero,
          freeOnly: true,
        }),
      )
      expect(pick).not.toBeNull()
      expect(pick!.exactMatch).toBe(false)
    })
  })

  describe('step 2 — family fallback (text routes are env-null by default)', () => {
    it('$0/freeOnly text route resolves to the free model, never a paid one', () => {
      const rows = [row('paid-text', paidInfo), row('free-text', freeInfo)]
      const pick = resolveRepresentativeRow(
        'text-code',
        rows,
        afford({
          isAffordable: freeAtZero,
          freeOnly: true,
        }),
      )
      expect(pick).not.toBeNull()
      expect(pick!.row.modelId).toBe('free-text')
      expect(pick!.exactMatch).toBe(false)
    })

    it('$0/freeOnly text route: a token-free model whose operator PRICES the image tools is not picked', () => {
      // The settings-aware floor (arm g) locks a model that is intrinsically
      // free but costs real money to run with the image budget on. Picking it
      // would only dead-end at the composer's send-time gate, which already
      // blocks that turn. Null → the listener's explicit add-funds block.
      const rows = [row('free-but-image-priced', freeInfo, [imageGenTool])]
      const pick = resolveRepresentativeRow(
        'text-code',
        rows,
        afford({
          isAffordable: (info, tools) => freeAtZero(info) && (tools?.length ?? 0) === 0,
          freeOnly: true,
        }),
      )
      expect(pick).toBeNull()
    })

    it('$0/freeOnly image route returns null — no free image model, never substitutes text', () => {
      const rows = [row('free-text', freeInfo), row('paid-image', imageInfo)]
      const pick = resolveRepresentativeRow(
        'image-generation-new',
        rows,
        afford({
          isAffordable: freeAtZero,
          freeOnly: true,
        }),
      )
      expect(pick).toBeNull()
    })

    it('picks the cheapest affordable model when the user can afford some', () => {
      const rows = [row('paid-text', paidInfo), row('cheaper-text', cheaperPaidInfo)]
      const pick = resolveRepresentativeRow(
        'text-code',
        rows,
        afford({
          isAffordable: () => true,
          freeOnly: false,
        }),
      )
      expect(pick).not.toBeNull()
      expect(pick!.row.modelId).toBe('cheaper-text')
    })

    it('non-freeOnly soft fallback: funded-but-cannot-afford keeps the eligible set', () => {
      // Spendable > 0 but affords nothing in the family → resolve anyway (the
      // send-time low-balance gate owns their add-funds case); cheapest wins.
      const rows = [row('paid-text', paidInfo), row('cheaper-text', cheaperPaidInfo)]
      const pick = resolveRepresentativeRow(
        'text-code',
        rows,
        afford({ isAffordable: () => false, freeOnly: false }),
      )
      expect(pick).not.toBeNull()
      expect(pick!.row.modelId).toBe('cheaper-text')
    })

    it('returns null when the route family is empty', () => {
      const rows = [row('paid-image', imageInfo)]
      const pick = resolveRepresentativeRow(
        'text-code',
        rows,
        afford({ isAffordable: () => true, freeOnly: false }),
      )
      expect(pick).toBeNull()
    })
  })

  // A funded account must not spend its daily free-ticket allowance on an Auto
  // turn it never chose. These assert the FILTER, not the ranking: the comparator
  // demotes free models only incidentally (via the image-tool tier, which a
  // settings change removes), so these fixtures deliberately leave that tier flat
  // — every row is text-only — and would resolve free without the exclusion.
  describe('funded accounts — free models leave the candidate set', () => {
    it('picks the cheapest PAID model even though a free one is cheaper', () => {
      const rows = [
        row('paid-text', paidInfo),
        row('free-text', freeInfo),
        row('cheaper-text', cheaperPaidInfo),
      ]
      const pick = resolveRepresentativeRow(
        'text-code',
        rows,
        afford({ isAffordable: () => true, freeOnly: false }),
      )
      expect(pick).not.toBeNull()
      expect(pick!.row.modelId).toBe('cheaper-text')
    })

    it('the SAME catalog still resolves free for a free-trial account', () => {
      // The guard arm: identical fixture, only the account posture differs. A $0
      // trial user's Auto text turns must keep landing on a free model.
      const rows = [
        row('paid-text', paidInfo),
        row('free-text', freeInfo),
        row('cheaper-text', cheaperPaidInfo),
      ]
      const pick = resolveRepresentativeRow(
        'text-code',
        rows,
        afford({ isAffordable: freeAtZero, freeOnly: true }),
      )
      expect(pick).not.toBeNull()
      expect(pick!.row.modelId).toBe('free-text')
    })

    it('leaves free models in while the balance is still loading', () => {
      // spendable === null → neither freeOnly nor funded. Restricting here would
      // flicker the pick mid-load; the send gate backstops instead.
      const rows = [row('paid-text', paidInfo), row('free-text', freeInfo)]
      const pick = resolveRepresentativeRow(
        'text-code',
        rows,
        afford({ isAffordable: () => true, freeOnly: false, funded: false }),
      )
      expect(pick).not.toBeNull()
      expect(pick!.row.modelId).toBe('free-text')
    })

    it('stays paid when no paid model is affordable, rather than falling back to free', () => {
      // Funded but nearly empty. Falling back to free here would silently
      // reinstate the allowance drain; instead Auto resolves to the cheapest paid
      // model and the re-enabled hard low-balance gate blocks pre-send.
      const rows = [
        row('free-text', freeInfo),
        row('paid-text', paidInfo),
        row('cheaper-text', cheaperPaidInfo),
      ]
      const pick = resolveRepresentativeRow(
        'text-code',
        rows,
        afford({ isAffordable: (info) => isFree(info), freeOnly: false }),
      )
      expect(pick).not.toBeNull()
      expect(pick!.row.modelId).toBe('cheaper-text')
    })

    it('keeps a free model as the last resort when the family has nothing else', () => {
      // Excluding free would empty the family outright — resolve anyway rather
      // than stranding Auto with no target at all.
      const rows = [row('free-text', freeInfo), row('other-free', freeInfo)]
      const pick = resolveRepresentativeRow(
        'text-code',
        rows,
        afford({ isAffordable: () => true, freeOnly: false }),
      )
      expect(pick).not.toBeNull()
      expect(pick!.row.modelId).toBe('free-text')
    })

    it('does NOT exclude a paid image model from a funded image route', () => {
      // The whole reason `isFree` wraps `isFreeModelInfo`: an image model is
      // token-free but per-image priced. A token-rates-only check would classify
      // it free and empty the funded user's image pool.
      const rows = [row('free-text', freeInfo), row('paid-image', imageInfo)]
      const pick = resolveRepresentativeRow(
        'image-generation-new',
        rows,
        afford({ isAffordable: () => true, freeOnly: false }),
      )
      expect(pick).not.toBeNull()
      expect(pick!.row.modelId).toBe('paid-image')
    })
  })
})
