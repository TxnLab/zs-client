import { afterEach, describe, expect, it, vi } from 'vitest'

import { PROTO_VERSION, protoVersionCompatible } from '@txnlab/zs-proto/wire'

import { fakeCapacity, fakeOperator, fakeTeeStatus } from '../test/fake-discovery.ts'
import {
  carryLapsesAt,
  catalogRowOf,
  catalogRowsOf,
  modelInfoOf,
  reachabilityOf,
} from './catalog-rows.ts'
import { DISCOVERY_SETTINGS } from './discovery.ts'

const NOW = 1_800_000_000_000

describe('reachabilityOf', () => {
  it('is ok when this cycle reached the node', () => {
    expect(reachabilityOf(fakeOperator({ id: 1 }, NOW), NOW)).toBe('ok')
  })

  it('is failing when this cycle reached the target and it failed, whatever it answered before', () => {
    const op = fakeOperator({ id: 1, reachable: false, reachableAsOf: NOW - 1 }, NOW)
    expect(reachabilityOf(op, NOW)).toBe('failing')
  })

  describe('a node that has answered', () => {
    it('is incompatible for a wire major this build cannot speak, even when reached', () => {
      const op = fakeOperator({ id: 1, protoVersion: '0.1' }, NOW)
      expect(protoVersionCompatible('0.1')).toBe(false)
      expect(reachabilityOf(op, NOW)).toBe('incompatible')
    })

    // zs-proto reads an answer with no version as the legacy major, which the
    // registry refuses, so the picker must not offer it as reachable.
    it("is incompatible when its answer carried no version ('')", () => {
      expect(protoVersionCompatible('')).toBe(false)
      expect(reachabilityOf(fakeOperator({ id: 1, protoVersion: '' }, NOW), NOW)).toBe(
        'incompatible',
      )
    })

    it('is incompatible from a carried answer too, not only this cycle’s', () => {
      const op = fakeOperator(
        { id: 1, probed: undefined, protoVersion: '0.1', reachableAsOf: NOW - 1 },
        NOW,
      )
      expect(reachabilityOf(op, NOW)).toBe('incompatible')
    })

    it('is ok when it speaks this build’s major', () => {
      expect(reachabilityOf(fakeOperator({ id: 1, protoVersion: PROTO_VERSION }, NOW), NOW)).toBe(
        'ok',
      )
    })
  })

  // Its version is not an answer yet, whatever the saved catalog says, so it
  // waits on the probe instead of being written off.
  describe('a node that never answered is never incompatible', () => {
    for (const protoVersion of ['', '0.1']) {
      it(`is probing until tried (protoVersion '${protoVersion}')`, () => {
        const op = fakeOperator(
          {
            id: 1,
            protoVersion,
            probed: undefined,
            lastRefreshAt: undefined,
            reachableAsOf: undefined,
          },
          NOW,
        )
        expect(reachabilityOf(op, NOW)).toBe('probing')
      })

      it(`is failing once tried (protoVersion '${protoVersion}')`, () => {
        const op = fakeOperator(
          {
            id: 1,
            protoVersion,
            probed: true,
            reachable: false,
            lastRefreshAt: NOW - 1,
            reachableAsOf: undefined,
          },
          NOW,
        )
        expect(reachabilityOf(op, NOW)).toBe('failing')
      })
    }
  })

  it('is probing for a node never tried this page load, even with a saved last answer', () => {
    const op = fakeOperator(
      { id: 1, probed: undefined, lastRefreshAt: undefined, reachableAsOf: undefined },
      NOW,
    )
    expect(reachabilityOf(op, NOW)).toBe('probing')
  })

  describe('an untried node this cycle carries its last answer for the carry window', () => {
    const carried = (age: number) =>
      fakeOperator(
        {
          id: 1,
          probed: undefined,
          reachable: false,
          lastRefreshAt: NOW - 1,
          reachableAsOf: NOW - age,
        },
        NOW,
      )

    it('is ok just inside the window', () => {
      expect(reachabilityOf(carried(DISCOVERY_SETTINGS.maxCarryAge - 1), NOW)).toBe('ok')
    })

    it('is failing once the window has closed', () => {
      expect(reachabilityOf(carried(DISCOVERY_SETTINGS.maxCarryAge), NOW)).toBe('failing')
    })

    it('is failing for a tried node that never answered', () => {
      const op = fakeOperator(
        { id: 1, probed: undefined, lastRefreshAt: NOW - 1, reachableAsOf: undefined },
        NOW,
      )
      expect(reachabilityOf(op, NOW)).toBe('failing')
    })
  })
})

describe('carryLapsesAt', () => {
  const carried = (id: number, age: number) =>
    fakeOperator({ id, probed: undefined, reachable: false, reachableAsOf: NOW - age }, NOW)
  const MAX = DISCOVERY_SETTINGS.maxCarryAge

  it('is when the next carried answer leaves the window', () => {
    expect(carryLapsesAt([carried(1, 10), carried(2, 20)], NOW)).toBe(NOW - 20 + MAX)
  })

  it('skips an answer already out of the window, and one exactly at its edge', () => {
    expect(carryLapsesAt([carried(1, MAX + 5), carried(2, MAX), carried(3, 10)], NOW)).toBe(
      NOW - 10 + MAX,
    )
  })

  it('is Infinity with nothing carried: a probed node, or one never answered', () => {
    const neverAnswered = fakeOperator({ id: 2, probed: undefined, reachableAsOf: undefined }, NOW)
    expect(carryLapsesAt([fakeOperator({ id: 1 }, NOW), neverAnswered], NOW)).toBe(Infinity)
  })
})

describe('modelInfoOf', () => {
  // A node that declared no version, so only the fields under test show.
  const op = fakeOperator({ id: 1, protoVersion: '' }, NOW)

  it('reads an absent capacity as no rates and no modalities', () => {
    expect(modelInfoOf(undefined, op)).toStrictEqual({ inputModalities: [], outputModalities: [] })
  })

  // The SDK keeps an absent number as 0 and an absent string as '', and this
  // app's readers tell "not advertised" apart by an absent field.
  it('reads every 0 and empty string as undeclared, keeping only the two base rates', () => {
    expect(modelInfoOf(fakeCapacity(), op)).toStrictEqual({
      inputModalities: [],
      outputModalities: [],
      inputUsdPer1m: 0,
      outputUsdPer1m: 0,
    })
  })

  it('carries declared capacity fields', () => {
    const info = modelInfoOf(
      fakeCapacity({
        inputModalities: ['text', 'image'],
        outputModalities: ['text'],
        contextWindow: 128_000,
        maxOutputTokens: 8_192,
        inputUsdPer1m: 0.5,
        outputUsdPer1m: 1.5,
        toolUse: true,
        tags: ['code'],
        toolCallRatesMicroUsdc: { zs_web_search: 2_000 },
        source: 'hf:org/model',
        canonicalId: 'org/model',
        retention: 'none',
        weightsDigest: 'sha256:aa',
      }),
      op,
    )
    expect(info).toMatchObject({
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
      contextWindow: 128_000,
      maxOutputTokens: 8_192,
      inputUsdPer1m: 0.5,
      outputUsdPer1m: 1.5,
      toolUse: true,
      tags: ['code'],
      toolCallRatesMicroUsdc: { zs_web_search: 2_000 },
      source: 'hf:org/model',
      canonicalId: 'org/model',
      retention: 'none',
      weightsDigest: 'sha256:aa',
    })
  })

  // Free cached reads are the deepest discount, not an undeclared one.
  it('keeps a 0 cache-read rate', () => {
    expect(modelInfoOf(fakeCapacity({ cacheReadUsdPer1m: 0 }), op).cacheReadUsdPer1m).toBe(0)
  })

  it('carries the image and vendor-tool fields only when positive', () => {
    const fields = {
      imageRateMicroUsdc: 1,
      imageEditRateMicroUsdc: 2,
      imageToolRateMicroUsdc: 3,
      imageEditToolRateMicroUsdc: 4,
      imageToolBaseMicroUsdc: 5,
      imageEditToolBaseMicroUsdc: 6,
      imageDefaultMicroUsdc: 7,
      imageEditDefaultMicroUsdc: 8,
      imageCapMicroUsdc: 9,
      imageEditCapMicroUsdc: 10,
      vendorToolCatchAllMicroUsdc: 11,
      vendorToolCallCap: 12,
      vendorToolTokensPerCall: 13,
    } as const
    expect(modelInfoOf(fakeCapacity(fields), op)).toMatchObject(fields)

    const negative = Object.fromEntries(Object.keys(fields).map((k) => [k, -1]))
    const info = modelInfoOf(fakeCapacity(negative), op)
    for (const k of Object.keys(fields)) expect(info, k).not.toHaveProperty(k)
  })

  it('marks the image routes served only when advertised', () => {
    const on = modelInfoOf(
      fakeCapacity({ advertisesImageGen: true, advertisesImageEdit: true }),
      op,
    )
    expect(on.servesImageGen).toBe(true)
    expect(on.servesImageEdit).toBe(true)
    const off = modelInfoOf(fakeCapacity(), op)
    expect(off).not.toHaveProperty('servesImageGen')
    expect(off).not.toHaveProperty('servesImageEdit')
  })

  describe('long-context tier', () => {
    const rates = {
      longContextInputUsdPer1m: 6,
      longContextOutputUsdPer1m: 30,
      longContextCacheReadUsdPer1m: 1.5,
    }

    it('is carried with a threshold above zero', () => {
      const info = modelInfoOf(fakeCapacity({ longContextThresholdTokens: 200_000, ...rates }), op)
      expect(info).toMatchObject({ longContextThresholdTokens: 200_000, ...rates })
    })

    // Rates without a threshold describe no tier: carried, a preview would bill
    // every prompt at them.
    it('is dropped whole without a threshold', () => {
      const info = modelInfoOf(fakeCapacity({ longContextThresholdTokens: 0, ...rates }), op)
      for (const k of ['longContextThresholdTokens', ...Object.keys(rates)]) {
        expect(info, k).not.toHaveProperty(k)
      }
    })
  })

  it('renames the reasoning fields to camel case', () => {
    expect(
      modelInfoOf(
        fakeCapacity({
          reasoning: { supported: true, allowed_efforts: ['low', 'high'], default_effort: 'low' },
        }),
        op,
      ).reasoning,
    ).toStrictEqual({ supported: true, allowedEfforts: ['low', 'high'], defaultEffort: 'low' })
    expect(
      modelInfoOf(fakeCapacity({ reasoning: { supported: false } }), op).reasoning,
    ).toStrictEqual({ supported: false })
  })

  it('renames the coordinates, reading a 0 parameter count as undeclared', () => {
    const info = modelInfoOf(
      fakeCapacity({
        coordinates: {
          family: 'qwen/qwen3',
          parameters: 30e9,
          active_parameters: 0,
          quantization: 'q4_k_m',
          variant: 'instruct',
        },
      }),
      op,
    )
    expect(info.coordinates).toEqual({
      family: 'qwen/qwen3',
      parameters: 30e9,
      quantization: 'q4_k_m',
      variant: 'instruct',
    })
    expect(info.coordinates?.activeParameters).toBeUndefined()
    expect(
      modelInfoOf(fakeCapacity({ coordinates: { active_parameters: 3e9 } }), op).coordinates
        ?.activeParameters,
    ).toBe(3e9)
  })

  it('drops coordinates that declare nothing', () => {
    const info = modelInfoOf(fakeCapacity({ coordinates: { parameters: 0 } }), op)
    expect(info).not.toHaveProperty('coordinates')
  })

  it('sets weightsUnverifiable only when true', () => {
    expect(modelInfoOf(fakeCapacity({ weightsUnverifiable: true }), op).weightsUnverifiable).toBe(
      true,
    )
    expect(modelInfoOf(fakeCapacity(), op)).not.toHaveProperty('weightsUnverifiable')
  })

  describe('operator-level fields ride on every model', () => {
    it('copies both min-charge fields when either is declared', () => {
      const tokens = fakeOperator({ id: 1, minChargeOutputTokens: 64 }, NOW)
      expect(modelInfoOf(fakeCapacity(), tokens)).toMatchObject({
        minChargeOutputTokens: 64,
        minChargeMicroUsdc: 0,
      })
      const usdc = fakeOperator({ id: 1, minChargeMicroUsdc: 100 }, NOW)
      expect(modelInfoOf(fakeCapacity(), usdc)).toMatchObject({
        minChargeOutputTokens: 0,
        minChargeMicroUsdc: 100,
      })
    })

    it('copies neither min-charge field when both are 0', () => {
      const info = modelInfoOf(fakeCapacity(), op)
      expect(info).not.toHaveProperty('minChargeOutputTokens')
      expect(info).not.toHaveProperty('minChargeMicroUsdc')
    })

    it('copies the tool-loop sizing and wire version when declared, even with no capacity', () => {
      const declared = fakeOperator(
        { id: 1, maxToolIters: 8, toolHeadroomPerIteration: 4_096, protoVersion: PROTO_VERSION },
        NOW,
      )
      expect(modelInfoOf(undefined, declared)).toMatchObject({
        maxToolIterations: 8,
        toolHeadroomPerIteration: 4_096,
        protoVersion: PROTO_VERSION,
      })
      const silent = modelInfoOf(undefined, op)
      expect(silent).not.toHaveProperty('maxToolIterations')
      expect(silent).not.toHaveProperty('toolHeadroomPerIteration')
      expect(silent).not.toHaveProperty('protoVersion')
    })
  })
})

describe('catalogRowOf', () => {
  it('carries the verified ephemeral with its expiry and mint time', () => {
    const row = catalogRowOf(
      fakeOperator(
        { id: 1, ephemeralRecipient: 'age1x', ephemeralExpiry: 2_000, ephemeralIssuedAt: 1_000 },
        NOW,
      ),
      NOW,
    )
    expect(row).toMatchObject({
      ephemeralRecipient: 'age1x',
      ephemeralExpiry: 2_000,
      ephemeralIssuedAt: 1_000,
    })
  })

  it('carries no ephemeral without an expiry', () => {
    const row = catalogRowOf(
      fakeOperator({ id: 1, ephemeralRecipient: 'age1x', ephemeralExpiry: 0 }, NOW),
      NOW,
    )
    expect(row).not.toHaveProperty('ephemeralRecipient')
    expect(row).not.toHaveProperty('ephemeralExpiry')
    expect(row).not.toHaveProperty('ephemeralIssuedAt')
  })

  it('carries no ephemeral without a recipient', () => {
    const row = catalogRowOf(fakeOperator({ id: 1, ephemeralRecipient: undefined }, NOW), NOW)
    expect(row).not.toHaveProperty('ephemeralRecipient')
    expect(row).not.toHaveProperty('ephemeralExpiry')
  })

  // The SDK verifies a node whose ephemeral it could not take against no key;
  // that verdict is about no key the row holds.
  it('drops the TEE verdict with the ephemeral', () => {
    for (const over of [{ ephemeralRecipient: undefined }, { ephemeralExpiry: 0 }]) {
      const row = catalogRowOf(
        fakeOperator({ id: 1, tee: fakeTeeStatus({ verified: false }), ...over }, NOW),
        NOW,
      )
      expect(row).not.toHaveProperty('tee')
    }
  })

  it('reads a node a later cycle skipped as tried, not probing', () => {
    const skipped = fakeOperator(
      { id: 1, probed: undefined, lastRefreshAt: undefined, reachableAsOf: undefined },
      NOW,
    )
    expect(catalogRowOf(skipped, NOW).reachability).toBe('probing')
    const row = catalogRowOf(skipped, NOW, NOW - 60_000)
    expect(row.reachability).toBe('failing')
    expect(row.lastResolvedAt).toBe(NOW - 60_000)
  })

  it('passes the TEE verdict, probe times and signer reading through', () => {
    const tee = fakeTeeStatus()
    const row = catalogRowOf(
      fakeOperator(
        {
          id: 1,
          tee,
          lastRefreshAt: NOW - 5,
          reachableAsOf: NOW - 10,
          signerSpendableMicroAlgos: 7_000_000,
        },
        NOW,
      ),
      NOW,
    )
    expect(row.tee).toBe(tee)
    expect(row.lastResolvedAt).toBe(NOW - 5)
    expect(row.reachableAsOf).toBe(NOW - 10)
    expect(row.signerSpendableMicroAlgos).toBe(7_000_000)
  })

  // 0 is a real reading (broke); only an absent one routes as funded.
  it('keeps a 0 signer reading, and leaves a never-read one absent', () => {
    expect(
      catalogRowOf(fakeOperator({ id: 1, signerSpendableMicroAlgos: 0 }, NOW), NOW)
        .signerSpendableMicroAlgos,
    ).toBe(0)
    const row = catalogRowOf(fakeOperator({ id: 1 }, NOW), NOW)
    expect(row).not.toHaveProperty('signerSpendableMicroAlgos')
    expect(row).not.toHaveProperty('tee')
  })

  it('leaves the probe times absent for a node never tried or never reached', () => {
    const row = catalogRowOf(
      fakeOperator({ id: 1, lastRefreshAt: undefined, reachableAsOf: undefined }, NOW),
      NOW,
    )
    expect(row).not.toHaveProperty('lastResolvedAt')
    expect(row).not.toHaveProperty('reachableAsOf')
  })

  it('carries the advertised version, and none when the node never said', () => {
    expect(
      catalogRowOf(fakeOperator({ id: 1, protoVersion: PROTO_VERSION }, NOW), NOW).protoVersion,
    ).toBe(PROTO_VERSION)
    expect(catalogRowOf(fakeOperator({ id: 1, protoVersion: '' }, NOW), NOW)).not.toHaveProperty(
      'protoVersion',
    )
  })

  it('builds one ModelInfo per model, from that model’s capacity', () => {
    const op = fakeOperator(
      { id: 1, serves: { a: { contextWindow: 1_000 }, b: { contextWindow: 2_000 } } },
      NOW,
    )
    const row = catalogRowOf(op, NOW)
    expect(row.models).toEqual(['a', 'b'])
    expect(row.models).not.toBe(op.models)
    expect(row.modelInfos.get('a')?.contextWindow).toBe(1_000)
    expect(row.modelInfos.get('b')?.contextWindow).toBe(2_000)
  })

  it('projects the builtin tools to their types', () => {
    const op = fakeOperator({ id: 1, builtinTools: [{ type: 'zs_web_search' }] }, NOW)
    expect(catalogRowOf(op, NOW).builtinTools).toEqual([{ type: 'zs_web_search' }])
    expect(catalogRowOf(fakeOperator({ id: 1 }, NOW), NOW).builtinTools).toEqual([])
  })

  it('takes its reachability from reachabilityOf', () => {
    const op = fakeOperator({ id: 1, protoVersion: '0.1' }, NOW)
    expect(catalogRowOf(op, NOW).reachability).toBe('incompatible')
  })

  describe('the routable node', () => {
    it('maps the chain fields and widens the ids and metrics to bigint', () => {
      const op = fakeOperator(
        {
          id: 7,
          nodeId: 3,
          nfdAppId: 99,
          metrics: { latencyEwmaMs: 812.9, tokensPerSecEwma: 41.7 },
        },
        NOW,
      )
      const node = catalogRowOf(op, NOW).operator
      expect(node).toEqual({
        id: 7n,
        nodeId: 3n,
        ownerAddr: op.ownerAddr,
        signingAddr: op.signingAddr,
        signingPubKey: op.ticketSigningKey,
        nfdAppId: 99n,
        baseUrl: op.baseUrl,
        ttftEwmaMs: 812n,
        tokensPerSecEwma: 41n,
        staging: 0,
      })
    })

    it('reads an absent NFD as 0', () => {
      expect(catalogRowOf(fakeOperator({ id: 1 }, NOW), NOW).operator.nfdAppId).toBe(0n)
    })

    it('maps staging to the on-chain 1/0', () => {
      expect(catalogRowOf(fakeOperator({ id: 1, staging: true }, NOW), NOW).operator.staging).toBe(
        1,
      )
      expect(catalogRowOf(fakeOperator({ id: 1, staging: false }, NOW), NOW).operator.staging).toBe(
        0,
      )
    })
  })
})

describe('catalogRowsOf', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('keeps every allowed node, in the snapshot’s order', () => {
    const ops = [fakeOperator({ id: 3 }, NOW), fakeOperator({ id: 1 }, NOW)]
    expect(catalogRowsOf(ops, NOW).map((r) => r.operator.id)).toEqual([3n, 1n])
  })

  // The guard is default-on; setup-env opts the suite into localnet, so this
  // turns it back off.
  it('drops a node whose base URL the host guard refuses, logging it once per URL', () => {
    vi.stubEnv('VITE_ZS_ALLOW_LOCALHOST', '')
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    const blocked = fakeOperator({ id: 2, baseUrl: 'http://127.0.0.1:9471' }, NOW)
    const ops = [fakeOperator({ id: 1 }, NOW), blocked, fakeOperator({ id: 3 }, NOW)]

    expect(catalogRowsOf(ops, NOW).map((r) => r.operator.id)).toEqual([1n, 3n])
    catalogRowsOf(ops, NOW)

    const lines = info.mock.calls.filter(([msg]) => String(msg).includes('127.0.0.1:9471'))
    expect(lines).toHaveLength(1)
    expect(String(lines[0][0])).toContain('2/1')
  })

  it('remembers a node’s last try across the snapshots that skip it', () => {
    const tried = new Map<string, number>()
    const triedOp = fakeOperator(
      { id: 1, probed: true, reachable: false, lastRefreshAt: NOW - 60_000 },
      NOW,
    )
    const [first] = catalogRowsOf([triedOp], NOW - 60_000, tried)
    expect(first.reachability).toBe('failing')

    const skipped = fakeOperator(
      { id: 1, probed: undefined, lastRefreshAt: undefined, reachableAsOf: undefined },
      NOW,
    )
    const [later] = catalogRowsOf([skipped], NOW, tried)
    expect(later.reachability).toBe('failing')
    expect(later.lastResolvedAt).toBe(NOW - 60_000)
    // A node of another key is not covered by it.
    const [other] = catalogRowsOf([{ ...skipped, nodeId: 2 }], NOW, tried)
    expect(other.reachability).toBe('probing')
  })

  it('keeps that node under the localnet opt-out', () => {
    const ops = [fakeOperator({ id: 2, baseUrl: 'http://127.0.0.1:9472' }, NOW)]
    expect(catalogRowsOf(ops, NOW).map((r) => r.operator.id)).toEqual([2n])
  })
})
