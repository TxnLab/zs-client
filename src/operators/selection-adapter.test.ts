import { beforeEach, describe, expect, it } from 'vitest'

import {
  PROTO_VERSION,
  bootstrapProtoVersion,
  protoVersionCompatible,
  setsRelayHopHeader,
} from '@txnlab/zs-proto/wire'
import type { RoutableNode } from '../algorand/operators.ts'
import type { CatalogRow, Reachability } from './catalog.ts'
import type { ModelInfo, ZsBuiltinToolEntry } from '../stream/operator-details.ts'
import {
  catalogRowKey,
  catalogRowToSelectionOperator,
  catalogRowsByNode,
  catalogToRelayPool,
  catalogToSelectionOperators,
  filterAttested,
  filterSignerFunded,
  filterStaging,
  idToNumber,
} from './selection-adapter.ts'
import { __resetTeeAttestationForTests, recordTeeVerdicts } from './tee-attestation.ts'
import { fakeTeeStatus } from '../test/fake-discovery.ts'

function operatorRecord(overrides: Partial<RoutableNode> = {}): RoutableNode {
  return {
    id: 1n,
    nodeId: 0n,
    ownerAddr: 'OWNER-ADDR',
    signingAddr: 'SIGNING-ADDR',
    signingPubKey: new Uint8Array(32),
    nfdAppId: 0n,
    baseUrl: 'https://node.example',
    ...overrides,
  }
}

function catalogRow(overrides: Partial<CatalogRow> = {}): CatalogRow {
  const modelInfos = overrides.modelInfos ?? new Map<string, ModelInfo>()
  return {
    operator: overrides.operator ?? operatorRecord(),
    models: overrides.models ?? Array.from(modelInfos.keys()),
    modelInfos,
    builtinTools: overrides.builtinTools ?? [],
    reachability: overrides.reachability ?? 'ok',
    protoVersion: overrides.protoVersion,
    tee: overrides.tee,
    ephemeralRecipient: overrides.ephemeralRecipient,
    signerSpendableMicroAlgos: overrides.signerSpendableMicroAlgos,
  }
}

describe('idToNumber', () => {
  it('narrows a bigint id to a number', () => {
    expect(idToNumber(0n)).toBe(0)
    expect(idToNumber(42n)).toBe(42)
  })

  it('throws when the id exceeds MAX_SAFE_INTEGER', () => {
    expect(() => idToNumber(BigInt(Number.MAX_SAFE_INTEGER) + 1n)).toThrow(RangeError)
  })
})

describe('catalogRowToSelectionOperator', () => {
  it('maps the on-chain + probe fields onto the shared descriptor', () => {
    const modelInfos = new Map<string, ModelInfo>([
      [
        'gpt-x',
        {
          inputModalities: ['text'],
          outputModalities: ['text'],
          contextWindow: 128_000,
          maxOutputTokens: 4_096,
          inputUsdPer1m: 0.5,
          outputUsdPer1m: 1.5,
          imageRateMicroUsdc: 0,
          servesImageGen: true,
          imageEditRateMicroUsdc: 0,
          servesImageEdit: true,
          imageToolRateMicroUsdc: 80_000,
          imageEditToolRateMicroUsdc: 40_000,
        },
      ],
    ])
    const tools: ZsBuiltinToolEntry[] = [{ type: 'zs_web_search' }]
    const op = catalogRowToSelectionOperator(
      catalogRow({
        operator: operatorRecord({ id: 7n, ownerAddr: 'OWNER-7', baseUrl: 'https://7.example' }),
        models: ['gpt-x'],
        modelInfos,
        builtinTools: tools,
        reachability: 'ok',
        protoVersion: '3.0',
      }),
    )

    expect(op.id).toBe(7)
    expect(op.owner_addr).toBe('OWNER-7')
    expect(op.base_url).toBe('https://7.example')
    expect(op.proto_version).toBe('3.0')
    expect(op.reachable).toBe(true)
    expect(op.tee_attested).toBe(false)
    expect(op.models).toEqual(['gpt-x'])
    expect(op.builtin_tools).toEqual(['zs_web_search'])
    expect(op.model_capacities['gpt-x']).toEqual({
      context_window: 128_000,
      max_output_tokens: 4_096,
      serves_image_gen: true,
      serves_image_edit: true,
      offers_image_gen_tool: true,
      offers_image_edit_tool: true,
      input_usd_per_1m: 0.5,
      output_usd_per_1m: 1.5,
      image_rate_micro_usdc: 0,
      image_edit_rate_micro_usdc: 0,
    })
  })

  // selectTargets price-sorts the dedicated image endpoints on these, so a
  // dropped projection would silently fall back to id order.
  it('projects the dedicated-route image rates onto the descriptor', () => {
    const modelInfos = new Map<string, ModelInfo>([
      [
        'sdxl',
        {
          inputModalities: ['text'],
          outputModalities: ['image'],
          servesImageGen: true,
          servesImageEdit: true,
          imageRateMicroUsdc: 100_000,
          imageEditRateMicroUsdc: 120_000,
        },
      ],
    ])
    const op = catalogRowToSelectionOperator(catalogRow({ models: ['sdxl'], modelInfos }))
    expect(op.model_capacities['sdxl'].image_rate_micro_usdc).toBe(100_000)
    expect(op.model_capacities['sdxl'].image_edit_rate_micro_usdc).toBe(120_000)
    // An image model carries no token rates — the reason the image sort exists.
    expect(op.model_capacities['sdxl'].input_usd_per_1m).toBe(0)
    expect(op.model_capacities['sdxl'].output_usd_per_1m).toBe(0)
  })

  it('only treats "ok" as reachable', () => {
    const states: Array<[Reachability, boolean]> = [
      ['ok', true],
      ['incompatible', false],
      ['probing', false],
      ['failing', false],
    ]
    for (const [reachability, expected] of states) {
      expect(catalogRowToSelectionOperator(catalogRow({ reachability })).reachable).toBe(expected)
    }
  })

  it('defaults missing capacity fields to 0 and missing protoVersion to empty string', () => {
    const modelInfos = new Map<string, ModelInfo>([
      ['m', { inputModalities: [], outputModalities: [] }],
    ])
    const op = catalogRowToSelectionOperator(catalogRow({ models: ['m'], modelInfos }))
    expect(op.proto_version).toBe('')
    expect(op.model_capacities['m']).toEqual({
      context_window: 0,
      max_output_tokens: 0,
      serves_image_gen: false,
      serves_image_edit: false,
      offers_image_gen_tool: false,
      offers_image_edit_tool: false,
      input_usd_per_1m: 0,
      output_usd_per_1m: 0,
      image_rate_micro_usdc: 0,
      image_edit_rate_micro_usdc: 0,
    })
  })
})

describe('catalogToSelectionOperators / catalogRowsByNode', () => {
  it('preserves order and round-trips by numeric id', () => {
    const rows = [
      catalogRow({ operator: operatorRecord({ id: 3n }) }),
      catalogRow({ operator: operatorRecord({ id: 1n }) }),
    ]
    const ops = catalogToSelectionOperators(rows)
    expect(ops.map((o) => o.id)).toEqual([3, 1])

    const byNode = catalogRowsByNode(rows)
    expect(byNode.get(catalogRowKey(3, 0))?.operator.id).toBe(3n)
    expect(byNode.get(catalogRowKey(1, 0))?.operator.id).toBe(1n)
    expect(byNode.size).toBe(2)
  })
})

describe('catalogToRelayPool', () => {
  it('preserves a probed proto_version but optimistically seeds an empty one', () => {
    const probed = catalogRow({
      operator: operatorRecord({ id: 1n }),
      reachability: 'ok',
      protoVersion: '9.9',
    })
    const unprobed = catalogRow({
      operator: operatorRecord({ id: 2n }),
      reachability: 'probing',
      protoVersion: undefined,
    })
    const pool = catalogToRelayPool([probed, unprobed])
    expect(pool[0].proto_version).toBe('9.9') // real probed version preserved
    expect(pool[1].proto_version).toBe(bootstrapProtoVersion()) // unprobed seeded relay-capable
  })

  // The seed must clear exactly one bar and no more: relay-ELIGIBLE, so cold
  // start can bootstrap (privacy mode needs a relay to run the probe that
  // learns the real version), but never marker-CAPABLE. Seeding the full
  // PROTO_VERSION would make every never-probed relay look like it owes us an
  // X-Zs-Relay-Hop header, and its first code-less 5xx would be charged to it
  // for omitting something nobody had established it could send. That bites
  // harder here than on the proxy, because this pool feeds dispatch too.
  it('seeds a version that is relay-eligible but never implies hop-marker support', () => {
    const unprobed = catalogRow({
      operator: operatorRecord({ id: 2n }),
      reachability: 'probing',
      protoVersion: undefined,
    })
    const seeded = catalogToRelayPool([unprobed])[0].proto_version
    expect(protoVersionCompatible(seeded)).toBe(true)
    expect(setsRelayHopHeader(seeded)).toBe(false)
    // And a real probed current-version peer IS marker-capable, so the gate
    // isn't just returning false for everything.
    expect(setsRelayHopHeader(PROTO_VERSION)).toBe(true)
  })
})

describe('signer funding', () => {
  const row = (id: bigint, spendable?: number): CatalogRow =>
    catalogRow({ operator: operatorRecord({ id }), signerSpendableMicroAlgos: spendable })

  it('projects the reading onto the descriptor, and leaves a never-read signer absent rather than 0', () => {
    expect(catalogRowToSelectionOperator(row(1n, 0)).signer_spendable_microalgos).toBe(0)
    expect(catalogRowToSelectionOperator(row(1n, 7_000_000)).signer_spendable_microalgos).toBe(
      7_000_000,
    )
    // 0 would read as "broke" and drop every node the pass has not reached yet.
    expect(catalogRowToSelectionOperator(row(1n)).signer_spendable_microalgos).toBeUndefined()
  })

  it('filterSignerFunded drops a signer strictly below the 5 ALGO floor and keeps an unread one', () => {
    const kept = filterSignerFunded([
      row(1n, 4_999_999),
      row(2n, 5_000_000),
      row(3n, 0),
      row(4n),
      row(5n, 50_000_000),
    ])
    expect(kept.map((r) => r.operator.id)).toEqual([2n, 4n, 5n])
  })

  // A relay only forwards; its signer pays nothing on the user's behalf, so a
  // broke node is still a fine relay — and thinning the pool on a funding
  // signal would shrink the rotation set the privacy property leans on.
  it('leaves the relay pool unfiltered', () => {
    const pool = catalogToRelayPool([row(1n, 0), row(2n, 9_000_000)])
    expect(pool.map((o) => o.id)).toEqual([1, 2])
  })
})

describe('filterStaging', () => {
  const production = catalogRow({ operator: operatorRecord({ id: 1n }) }) // staging absent ⇒ production
  const explicitProd = catalogRow({ operator: operatorRecord({ id: 2n, staging: 0 }) })
  const staging = catalogRow({ operator: operatorRecord({ id: 3n, staging: 1 }) })
  // Any nonzero value is staging (matches the Go side's `!= 0`), not just 1.
  const stagingHigh = catalogRow({ operator: operatorRecord({ id: 4n, staging: 2 }) })

  it('drops staging nodes by default (allowStaging false)', () => {
    const kept = filterStaging([production, explicitProd, staging, stagingHigh], false)
    expect(kept.map((r) => r.operator.id)).toEqual([1n, 2n]) // staging ops 3 (=1) and 4 (=2) excluded
  })

  it('keeps every node when allowStaging is true', () => {
    const kept = filterStaging([production, explicitProd, staging, stagingHigh], true)
    expect(kept.map((r) => r.operator.id)).toEqual([1n, 2n, 3n, 4n])
  })

  it('treats absent staging as production; any nonzero value drops', () => {
    expect(filterStaging([production], false)).toEqual([production])
    expect(filterStaging([stagingHigh], false)).toEqual([]) // staging===2 still drops
  })
})

// The routing half of the confidential-mode work. `tee_attested` on the shared
// descriptor is THIS BROWSER'S verdict; a node's own `tee.mode` (and its
// `retention: tee_attested`) are strings an operator writes, and routing on
// either would let them elect themselves into the attested set with a config
// edit.
describe('tee_attested on the routing descriptor', () => {
  const EPHEMERAL = 'age1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqsuqqqq'

  beforeEach(() => {
    __resetTeeAttestationForTests()
  })

  it('is false for a node that advertises nothing', () => {
    expect(catalogRowToSelectionOperator(catalogRow()).tee_attested).toBe(false)
  })

  // The one that matters: advertising is not attesting. A verdict whose check
  // could not run, or a pass that rested on neither reference check, is what a
  // node that merely advertises a TEE can reach.
  it('is false for a node whose verdict is not attested', () => {
    for (const tee of [
      fakeTeeStatus({ verified: false, failureTag: 'collateral_unreachable' }),
      fakeTeeStatus({ verified: false, failureTag: 'measurement_mismatch' }),
      fakeTeeStatus({ osImageChecked: false }),
      fakeTeeStatus({ composeReleaseChecked: false }),
    ]) {
      const row = catalogRow({ tee, ephemeralRecipient: EPHEMERAL })
      expect(catalogRowToSelectionOperator(row).tee_attested, JSON.stringify(tee)).toBe(false)
    }
  })

  it('is true for an attested verdict about the node’s current recipient', () => {
    const row = catalogRow({
      operator: operatorRecord({ id: 9n, nodeId: 2n }),
      tee: fakeTeeStatus(),
      ephemeralRecipient: EPHEMERAL,
    })
    expect(catalogRowToSelectionOperator(row).tee_attested).toBe(true)
  })

  // The verdict was reached against a recipient; a row that has none (an
  // expired advertisement) has nothing that verdict is about.
  it('is false for an attested verdict with no recipient', () => {
    const row = catalogRow({ tee: fakeTeeStatus() })
    expect(catalogRowToSelectionOperator(row).tee_attested).toBe(false)
  })
})

describe('filterAttested', () => {
  const EPHEMERAL = 'age1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqsuqqqq'
  const plain = catalogRow({ operator: operatorRecord({ id: 1n }) })
  const unchecked = catalogRow({
    operator: operatorRecord({ id: 2n }),
    tee: fakeTeeStatus({ verified: false, failureTag: 'collateral_unreachable' }),
    ephemeralRecipient: EPHEMERAL,
  })
  const attested = catalogRow({
    operator: operatorRecord({ id: 3n }),
    tee: fakeTeeStatus(),
    ephemeralRecipient: EPHEMERAL,
  })

  beforeEach(() => {
    __resetTeeAttestationForTests()
  })

  it('is a no-op when the preference is off', () => {
    expect(filterAttested([plain, unchecked, attested], false)).toEqual([
      plain,
      unchecked,
      attested,
    ])
  })

  // Advertising is not enough here either — the picker's serving-operator list
  // is clickable, so a node the routing gate will refuse must not be offered.
  it('drops an unattested node, including one whose TEE could not be checked', () => {
    expect(filterAttested([plain, unchecked], true)).toEqual([])
  })

  it('keeps a node the registry attested', () => {
    expect(filterAttested([plain, unchecked, attested], true)).toEqual([attested])
  })

  // The reported bug, at the seam where it actually bit: the node's ephemeral
  // rotates, the registry drops the expired advertisement, and the picker used
  // to drop the row until the next probe — a genuinely attested node blinking
  // out roughly every twenty minutes.
  //
  // The two assertions together are the whole design. The row STAYS (rendering
  // it sends no prompt) while the routing descriptor goes false (a prompt must
  // not reach a key nothing has attested). Asserting either alone would let the
  // two predicates collapse back into one.
  it('keeps a re-checking node in the picker while making it unroutable', () => {
    recordTeeVerdicts([attested])
    const rotated: CatalogRow = { ...attested, ephemeralRecipient: undefined }

    expect(filterAttested([plain, rotated], true)).toEqual([rotated])
    expect(catalogRowToSelectionOperator(rotated).tee_attested).toBe(false)
  })

  // The grace is earned by an attested verdict this tab saw, not granted to any
  // row between keys.
  it('drops a node between keys that this tab never saw attested', () => {
    const rotated: CatalogRow = { ...attested, ephemeralRecipient: undefined }
    expect(filterAttested([plain, rotated], true)).toEqual([])
  })
})
