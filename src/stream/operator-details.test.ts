import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fetchSignedDeepDetails } from '../test/signed-details.ts'
import {
  type ModelInfo,
  modelIdentityKey,
  modelImagePricing,
  modelInfoAcceptsImageInput,
  servesImageEdit,
  servesImageGen,
  usesImageEditRate,
  usesImageRate,
} from './operator-details.ts'
import { PROTO_VERSION } from '@txnlab/zs-proto/wire'

const NODE_BASE_URL = 'http://localhost/api/zs'

// The drill-in is the one place the client still reads a details body itself,
// so the wire → ModelInfo reading is pinned through it. The fixtures list
// several models so one body serves every lookup in a test.
const modelOf = (id: string, fetchMock: typeof fetch) =>
  fetchSignedDeepDetails(NODE_BASE_URL, id, [], fetchMock)

describe('fetchModelDeepDetails: reading one model', () => {
  let warnSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    warnSpy.mockRestore()
  })

  it('parses models[] entries; returns ModelInfo for known ids and null for unknown', async () => {
    const fetchMock = (async () =>
      new Response(
        JSON.stringify({
          builtin_tools: [
            {
              type: 'zs_web_search',
              name: 'zs_web_search',
              description: 'web search',
              parameters: {},
            },
          ],
          models: [
            {
              id: 'gpt-image',
              input_modalities: ['text', 'image'],
              output_modalities: ['text'],
              context_window: 128000,
              max_output_tokens: 4096,
            },
            {
              id: 'gpt-text',
              input_modalities: ['text'],
              output_modalities: ['text'],
              context_window: 32000,
              max_output_tokens: 2048,
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )) as unknown as typeof fetch

    // An omitted base rate reads as 0, as Go decodes it; every node sends both.
    const a = await modelOf('gpt-image', fetchMock)
    expect(a).toEqual({
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
      contextWindow: 128000,
      maxOutputTokens: 4096,
      inputUsdPer1m: 0,
      outputUsdPer1m: 0,
    })

    const b = await modelOf('gpt-text', fetchMock)
    expect(b).toEqual({
      inputModalities: ['text'],
      outputModalities: ['text'],
      contextWindow: 32000,
      maxOutputTokens: 2048,
      inputUsdPer1m: 0,
      outputUsdPer1m: 0,
    })

    const missing = await modelOf('unknown-model', fetchMock)
    expect(missing).toBeNull()
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it('parses the cache-read discount: present (incl 0 = free), absent when not advertised', async () => {
    const fetchMock = (async () =>
      new Response(
        JSON.stringify({
          models: [
            {
              id: 'discounted',
              input_rate_usd_per_1m: 0.5,
              output_rate_usd_per_1m: 2.0,
              cache_read_rate_usd_per_1m: 0.1,
            },
            {
              // 0 is a real, present discount (free cached reads) — must parse
              // as 0, NOT be dropped like the image rates' 0-sentinel.
              id: 'free-cache',
              input_rate_usd_per_1m: 0.5,
              output_rate_usd_per_1m: 2.0,
              cache_read_rate_usd_per_1m: 0,
            },
            {
              // No discount → the node omits the field → undefined here.
              id: 'no-discount',
              input_rate_usd_per_1m: 0.5,
              output_rate_usd_per_1m: 2.0,
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )) as unknown as typeof fetch

    const discounted = await modelOf('discounted', fetchMock)
    expect(discounted?.cacheReadUsdPer1m).toBe(0.1)

    const free = await modelOf('free-cache', fetchMock)
    expect(free?.cacheReadUsdPer1m).toBe(0)

    const none = await modelOf('no-discount', fetchMock)
    expect(none?.cacheReadUsdPer1m).toBeUndefined()
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it('parses the long-context tier: threshold + high rates, cache present incl 0, absent when no tier', async () => {
    const fetchMock = (async () =>
      new Response(
        JSON.stringify({
          models: [
            {
              id: 'tiered',
              input_rate_usd_per_1m: 2.0,
              output_rate_usd_per_1m: 6.0,
              long_context_threshold_tokens: 200000,
              long_context_input_rate_usd_per_1m: 4.0,
              long_context_output_rate_usd_per_1m: 12.0,
              long_context_cache_read_rate_usd_per_1m: 2.0,
            },
            {
              // Tier present but no high-tier cache discount → the node omits the field.
              id: 'tiered-no-cache',
              input_rate_usd_per_1m: 2.0,
              output_rate_usd_per_1m: 6.0,
              long_context_threshold_tokens: 200000,
              long_context_input_rate_usd_per_1m: 4.0,
              long_context_output_rate_usd_per_1m: 12.0,
            },
            {
              // No tier → none of the long_context_* keys.
              id: 'no-tier',
              input_rate_usd_per_1m: 2.0,
              output_rate_usd_per_1m: 6.0,
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )) as unknown as typeof fetch

    const tiered = await modelOf('tiered', fetchMock)
    expect(tiered?.longContextThresholdTokens).toBe(200000)
    expect(tiered?.longContextInputUsdPer1m).toBe(4.0)
    expect(tiered?.longContextOutputUsdPer1m).toBe(12.0)
    expect(tiered?.longContextCacheReadUsdPer1m).toBe(2.0)

    const noCache = await modelOf('tiered-no-cache', fetchMock)
    expect(noCache?.longContextThresholdTokens).toBe(200000)
    expect(noCache?.longContextInputUsdPer1m).toBe(4.0)
    expect(noCache?.longContextCacheReadUsdPer1m).toBeUndefined()

    const flat = await modelOf('no-tier', fetchMock)
    expect(flat?.longContextThresholdTokens).toBeUndefined()
    expect(flat?.longContextInputUsdPer1m).toBeUndefined()
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it('copies operator-level tool-loop reserve sizing onto every model', async () => {
    const fetchMock = (async () =>
      new Response(
        JSON.stringify({
          max_tool_iterations: 4,
          tool_headroom_per_iteration: 3500,
          models: [
            { id: 'a', input_modalities: ['text'], output_modalities: ['text'] },
            { id: 'b', input_modalities: ['text'], output_modalities: ['text'] },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )) as unknown as typeof fetch

    const a = await modelOf('a', fetchMock)
    expect(a?.maxToolIterations).toBe(4)
    expect(a?.toolHeadroomPerIteration).toBe(3500)
    // Operator-level (top-level) fields apply to every model in the response.
    const b = await modelOf('b', fetchMock)
    expect(b?.maxToolIterations).toBe(4)
    expect(b?.toolHeadroomPerIteration).toBe(3500)
    expect(warnSpy).not.toHaveBeenCalled()
  })

  // The reserve's min_price check and the tool-fee headroom read these; a
  // dropped or mis-keyed copy fails open with nothing else to notice.
  it('copies the minimum charge onto every model and reads per-call tool pricing', async () => {
    const fetchMock = (async () =>
      new Response(
        JSON.stringify({
          min_charge_output_tokens: 1000,
          min_charge_microusdc: 2500,
          models: [
            {
              id: 'a',
              tool_call_rates_micro_usdc: { web_search: 10_000 },
              vendor_tool_catchall_micro_usdc: 5_000,
              vendor_tool_call_cap: 8,
              vendor_tool_tokens_per_call: 0,
            },
            { id: 'b' },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )) as unknown as typeof fetch

    const a = await modelOf('a', fetchMock)
    expect(a?.minChargeOutputTokens).toBe(1000)
    expect(a?.minChargeMicroUsdc).toBe(2500)
    expect(a?.toolCallRatesMicroUsdc).toEqual({ web_search: 10_000 })
    expect(a?.vendorToolCatchAllMicroUsdc).toBe(5_000)
    expect(a?.vendorToolCallCap).toBe(8)
    // A zero vendor figure is an omitted one.
    expect(a?.vendorToolTokensPerCall).toBeUndefined()
    const b = await modelOf('b', fetchMock)
    expect(b?.minChargeOutputTokens).toBe(1000)
    expect(b?.minChargeMicroUsdc).toBe(2500)
    expect(b?.toolCallRatesMicroUsdc).toBeUndefined()
    expect(b?.vendorToolCallCap).toBeUndefined()
  })

  // Either minimum-charge field alone is still a minimum charge; dropping it
  // reads as 0/0 and the price gate skips the min_price bound.
  it('copies a minimum charge that advertises only one of its two fields', async () => {
    for (const [field, value, read] of [
      ['min_charge_microusdc', 500, 'minChargeMicroUsdc'],
      ['min_charge_output_tokens', 800, 'minChargeOutputTokens'],
    ] as const) {
      const fetchMock = (async () =>
        new Response(JSON.stringify({ [field]: value, models: [{ id: 'a' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })) as unknown as typeof fetch
      expect((await modelOf('a', fetchMock))?.[read]).toBe(value)
    }
  })

  // The per-model protoVersion is read downstream; a node with no tool loop
  // must not read as legacy.
  it('copies proto_version onto each model without any tool-loop fields', async () => {
    const fetchMock = (async () =>
      new Response(JSON.stringify({ proto_version: PROTO_VERSION, models: [{ id: 'a' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as unknown as typeof fetch
    expect((await modelOf('a', fetchMock))?.protoVersion).toBe(PROTO_VERSION)
  })

  // A tier at threshold 0 would price every ticket at the surcharge rates.
  it('reads a long-context threshold of 0 as no tier', async () => {
    const fetchMock = (async () =>
      new Response(
        JSON.stringify({
          models: [
            { id: 'a', long_context_threshold_tokens: 0, long_context_input_rate_usd_per_1m: 9 },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )) as unknown as typeof fetch
    const a = await modelOf('a', fetchMock)
    expect(a?.longContextThresholdTokens).toBeUndefined()
    expect(a?.longContextInputUsdPer1m).toBeUndefined()
  })

  it('reads an explicit serves_image_gen / serves_image_edit false as not served', async () => {
    const fetchMock = (async () =>
      new Response(
        JSON.stringify({
          models: [{ id: 'a', serves_image_gen: false, serves_image_edit: false }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )) as unknown as typeof fetch
    const a = await modelOf('a', fetchMock)
    expect(a?.servesImageGen).toBeUndefined()
    expect(a?.servesImageEdit).toBeUndefined()
  })

  it('reads a coordinate of 0 as no coordinate', async () => {
    const fetchMock = (async () =>
      new Response(
        JSON.stringify({
          models: [
            { id: 'zero', coordinates: { parameters: 0, active_parameters: 0 } },
            { id: 'sized', coordinates: { parameters: 7e9, active_parameters: 1e9 } },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )) as unknown as typeof fetch

    expect((await modelOf('zero', fetchMock))?.coordinates).toBeUndefined()
    expect((await modelOf('sized', fetchMock))?.coordinates).toMatchObject({
      parameters: 7e9,
      activeParameters: 1e9,
    })
  })

  it('leaves tool-loop reserve sizing undefined when the operator omits it', async () => {
    const fetchMock = (async () =>
      new Response(
        JSON.stringify({
          models: [{ id: 'a', input_modalities: ['text'], output_modalities: ['text'] }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )) as unknown as typeof fetch

    const a = await modelOf('a', fetchMock)
    expect(a?.maxToolIterations).toBeUndefined()
    expect(a?.toolHeadroomPerIteration).toBeUndefined()
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it('parses advisory caps (reasoning/tool_use/tags); omits malformed shapes but keeps explicit false', async () => {
    const fetchMock = (async () =>
      new Response(
        JSON.stringify({
          models: [
            {
              id: 'caps',
              input_modalities: ['text'],
              output_modalities: ['text'],
              reasoning: {
                supported: true,
                allowed_efforts: ['off', 'low', 'high'],
                default_effort: 'low',
              },
              tool_use: true,
              tags: ['nsfw', 'code'],
            },
            {
              id: 'nf',
              input_modalities: ['text'],
              output_modalities: ['text'],
              reasoning: true, // bad shape (not an object) → omitted, not crashing
              tool_use: false, // explicit false is meaningful, must survive
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )) as unknown as typeof fetch

    const caps = await modelOf('caps', fetchMock)
    expect(caps).toEqual({
      inputModalities: ['text'],
      outputModalities: ['text'],
      inputUsdPer1m: 0,
      outputUsdPer1m: 0,
      reasoning: { supported: true, allowedEfforts: ['off', 'low', 'high'], defaultEffort: 'low' },
      toolUse: true,
      tags: ['nsfw', 'code'],
    })

    const nf = await modelOf('nf', fetchMock)
    expect(nf).toEqual({
      inputModalities: ['text'],
      outputModalities: ['text'],
      inputUsdPer1m: 0,
      outputUsdPer1m: 0,
      toolUse: false,
    })
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it('defaults missing input/output modalities to []; omits missing optional numbers', async () => {
    const fetchMock = (async () =>
      new Response(
        JSON.stringify({
          models: [{ id: 'sparse' }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )) as unknown as typeof fetch

    const info = await modelOf('sparse', fetchMock)
    expect(info).toEqual({
      inputModalities: [],
      outputModalities: [],
      inputUsdPer1m: 0,
      outputUsdPer1m: 0,
    })
    expect(info && 'contextWindow' in info).toBe(false)
    expect(info && 'maxOutputTokens' in info).toBe(false)
  })

  it('fail-open: well-formed body without models field → null lookup, no warn', async () => {
    const fetchMock = (async () =>
      new Response(JSON.stringify({ builtin_tools: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as unknown as typeof fetch

    const info = await modelOf('m1', fetchMock)
    expect(info).toBeNull()
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it('fail-open: empty models array → null lookup, no warn', async () => {
    const fetchMock = (async () =>
      new Response(JSON.stringify({ models: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as unknown as typeof fetch

    const info = await modelOf('m1', fetchMock)
    expect(info).toBeNull()
    expect(warnSpy).not.toHaveBeenCalled()
  })

  // zs-proto's parser drops a malformed field and keeps the rest.
  it('malformed models (non-array) read as none', async () => {
    const fetchMock = (async () =>
      new Response(
        JSON.stringify({ models: 'not an array', builtin_tools: [{ type: 'zs_web_search' }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )) as unknown as typeof fetch

    const info = await modelOf('m1', fetchMock)
    expect(info).toBeNull()
  })

  it('per-entry validation: entry missing id is skipped silently', async () => {
    const fetchMock = (async () =>
      new Response(
        JSON.stringify({
          models: [
            { input_modalities: ['text'], output_modalities: ['text'] },
            { id: 'good', input_modalities: ['text'], output_modalities: ['text'] },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )) as unknown as typeof fetch

    const good = await modelOf('good', fetchMock)
    expect(good).not.toBeNull()
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it('per-entry validation: input_modalities present-but-not-array → entry silently skipped', async () => {
    const fetchMock = (async () =>
      new Response(
        JSON.stringify({
          models: [{ id: 'bad', input_modalities: 'text', output_modalities: ['text'] }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )) as unknown as typeof fetch

    const info = await modelOf('bad', fetchMock)
    expect(info).toBeNull()
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it('parses image_rate_micro_usdc and image_edit_rate_micro_usdc; omits non-positive / non-number', async () => {
    const fetchMock = (async () =>
      new Response(
        JSON.stringify({
          models: [
            {
              id: 'flux-both',
              input_modalities: ['text', 'image'],
              output_modalities: ['image'],
              image_rate_micro_usdc: 100000,
              serves_image_gen: true,
              image_edit_rate_micro_usdc: 200000,
              serves_image_edit: true,
            },
            {
              id: 'flux-edit-only',
              input_modalities: ['text', 'image'],
              output_modalities: ['image'],
              image_edit_rate_micro_usdc: 150000,
              serves_image_edit: true,
            },
            {
              id: 'flux-zero',
              output_modalities: ['image'],
              image_rate_micro_usdc: 0,
              image_edit_rate_micro_usdc: 0,
            },
            {
              id: 'flux-garbled',
              output_modalities: ['image'],
              image_edit_rate_micro_usdc: 'nope',
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )) as unknown as typeof fetch

    const both = await modelOf('flux-both', fetchMock)
    expect(both?.imageRateMicroUsdc).toBe(100000)
    expect(both?.imageEditRateMicroUsdc).toBe(200000)

    const editOnly = await modelOf('flux-edit-only', fetchMock)
    expect(editOnly && 'imageRateMicroUsdc' in editOnly).toBe(false)
    expect(editOnly?.imageEditRateMicroUsdc).toBe(150000)

    const zero = await modelOf('flux-zero', fetchMock)
    expect(zero).not.toBeNull()
    expect(zero && 'imageRateMicroUsdc' in zero).toBe(false)
    expect(zero && 'imageEditRateMicroUsdc' in zero).toBe(false)

    // A garbled price drops the model: read as absent, it would price as free.
    expect(await modelOf('flux-garbled', fetchMock)).toBeNull()
  })

  it('parses image_rate_micro_usdc / image_edit_rate_micro_usdc; servesImageGen/Edit accept rate-only', async () => {
    const fetchMock = (async () =>
      new Response(
        JSON.stringify({
          models: [
            {
              id: 'flux-rate',
              input_modalities: ['text', 'image'],
              output_modalities: ['image'],
              image_rate_micro_usdc: 40000,
              image_edit_rate_micro_usdc: 60000,
            },
            {
              id: 'flux-rate-bad',
              output_modalities: ['image'],
              image_rate_micro_usdc: 0,
              image_edit_rate_micro_usdc: 0,
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )) as unknown as typeof fetch

    const rate = await modelOf('flux-rate', fetchMock)
    expect(rate?.imageRateMicroUsdc).toBe(40000)
    expect(rate?.imageEditRateMicroUsdc).toBe(60000)
    // A rate-priced model is image-capable via the serves_image_* signal.
    expect(servesImageGen(rate)).toBe(true)
    expect(servesImageEdit(rate)).toBe(true)

    const bad = await modelOf('flux-rate-bad', fetchMock)
    expect(bad && 'imageRateMicroUsdc' in bad).toBe(false)
    expect(bad && 'imageEditRateMicroUsdc' in bad).toBe(false)
    expect(servesImageGen(bad)).toBe(false)
    expect(servesImageEdit(bad)).toBe(false)
  })

  it('parses serves_image_gen / serves_image_edit; a free rate route (0 rate) is reachable and rate-billed', async () => {
    const fetchMock = (async () =>
      new Response(
        JSON.stringify({
          models: [
            // Deliberately-free rate route: the node serves it but advertises a
            // 0 rate (dropped by omitempty), carrying the explicit serves flags.
            {
              id: 'flux-free',
              input_modalities: ['text', 'image'],
              output_modalities: ['image'],
              serves_image_gen: true,
              serves_image_edit: true,
            },
            // Dedicated rate route: served, but not a tool model.
            {
              id: 'flux-factor',
              output_modalities: ['image'],
              image_rate_micro_usdc: 200_000,
              serves_image_gen: true,
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )) as unknown as typeof fetch

    const free = await modelOf('flux-free', fetchMock)
    expect(free?.servesImageGen).toBe(true)
    expect(free?.servesImageEdit).toBe(true)
    expect(free && 'imageRateMicroUsdc' in free).toBe(false) // 0 rate dropped on the wire
    // Eligible despite the 0 rate, and the basis is the rate path (factor == 0).
    expect(servesImageGen(free)).toBe(true)
    expect(servesImageEdit(free)).toBe(true)
    expect(usesImageRate(free)).toBe(true)
    expect(usesImageEditRate(free)).toBe(true)

    const factor = await modelOf('flux-factor', fetchMock)
    // Served on the rate basis (microUSDC rate is the only basis now).
    expect(servesImageGen(factor)).toBe(true)
    expect(usesImageRate(factor)).toBe(true)
  })

  it('parses image_tool_rate_micro_usdc / image_edit_tool_rate_micro_usdc independently of the dedicated-route rates', async () => {
    const fetchMock = (async () =>
      new Response(
        JSON.stringify({
          models: [
            {
              // A chat model that offers the in-loop image tools: it carries
              // the *tool* rates (cap + per-1024²-standard base) but NOT the
              // dedicated-route ones.
              id: 'chat-with-image-tools',
              input_modalities: ['text', 'image'],
              output_modalities: ['text'],
              image_tool_rate_micro_usdc: 1000,
              image_edit_tool_rate_micro_usdc: 2000,
              image_tool_base_micro_usdc: 500,
              image_edit_tool_base_micro_usdc: 1000,
            },
            {
              // Pre-base node: ships only the cap, no base field.
              id: 'chat-gen-tool-only',
              input_modalities: ['text'],
              output_modalities: ['text'],
              image_tool_rate_micro_usdc: 1500,
            },
            {
              id: 'chat-bad-tool-factors',
              output_modalities: ['text'],
              image_tool_rate_micro_usdc: 0,
              image_edit_tool_rate_micro_usdc: 0,
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )) as unknown as typeof fetch

    const both = await modelOf('chat-with-image-tools', fetchMock)
    expect(both?.imageToolRateMicroUsdc).toBe(1000)
    expect(both?.imageEditToolRateMicroUsdc).toBe(2000)
    expect(both?.imageToolBaseMicroUsdc).toBe(500)
    expect(both?.imageEditToolBaseMicroUsdc).toBe(1000)
    // Tool rates must not be conflated with the dedicated-route rates.
    expect(both && 'imageRateMicroUsdc' in both).toBe(false)
    expect(both && 'imageEditRateMicroUsdc' in both).toBe(false)

    const genOnly = await modelOf('chat-gen-tool-only', fetchMock)
    expect(genOnly?.imageToolRateMicroUsdc).toBe(1500)
    // Pre-base node omits the base field (modelImagePricing falls back to the cap).
    expect(genOnly && 'imageToolBaseMicroUsdc' in genOnly).toBe(false)
    expect(genOnly && 'imageEditToolRateMicroUsdc' in genOnly).toBe(false)

    const bad = await modelOf('chat-bad-tool-factors', fetchMock)
    expect(bad && 'imageToolRateMicroUsdc' in bad).toBe(false)
    expect(bad && 'imageEditToolRateMicroUsdc' in bad).toBe(false)
  })

  it('parses the dedicated route display companions (default / cap) alongside the rate', async () => {
    const fetchMock = (async () =>
      new Response(
        JSON.stringify({
          models: [
            {
              // Pinned to 2k: the rate is the ÷4 unit, default/cap the truth.
              id: 'img-pinned',
              output_modalities: ['image'],
              serves_image_gen: true,
              serves_image_edit: true,
              image_rate_micro_usdc: 5500,
              image_edit_rate_micro_usdc: 5500,
              image_default_micro_usdc: 22000,
              image_edit_default_micro_usdc: 22000,
              image_cap_micro_usdc: 22000,
              image_edit_cap_micro_usdc: 22000,
            },
            {
              // Pre-field node (or an operator with no size knobs): rate only.
              id: 'img-bare',
              output_modalities: ['image'],
              serves_image_gen: true,
              image_rate_micro_usdc: 100000,
            },
            {
              id: 'img-bad',
              output_modalities: ['image'],
              serves_image_gen: true,
              image_rate_micro_usdc: 100000,
              image_default_micro_usdc: 0,
              image_cap_micro_usdc: 0,
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )) as unknown as typeof fetch

    const pinned = await modelOf('img-pinned', fetchMock)
    expect(pinned?.imageRateMicroUsdc).toBe(5500)
    expect(pinned?.imageDefaultMicroUsdc).toBe(22000)
    expect(pinned?.imageEditDefaultMicroUsdc).toBe(22000)
    expect(pinned?.imageCapMicroUsdc).toBe(22000)
    expect(pinned?.imageEditCapMicroUsdc).toBe(22000)

    const bare = await modelOf('img-bare', fetchMock)
    expect(bare?.imageRateMicroUsdc).toBe(100000)
    expect(bare && 'imageDefaultMicroUsdc' in bare).toBe(false)
    expect(bare && 'imageCapMicroUsdc' in bare).toBe(false)

    // Zero values are dropped rather than read as a real price.
    const bad = await modelOf('img-bad', fetchMock)
    expect(bad && 'imageDefaultMicroUsdc' in bad).toBe(false)
    expect(bad && 'imageCapMicroUsdc' in bad).toBe(false)
  })
})

describe('modelImagePricing', () => {
  const mi = (partial: Partial<ModelInfo>): ModelInfo => ({
    inputModalities: ['text'],
    outputModalities: ['text'],
    ...partial,
  })

  it('returns null for both modes on a non-image model', () => {
    expect(modelImagePricing(mi({}))).toEqual({ generate: null, edit: null })
    expect(modelImagePricing(null)).toEqual({ generate: null, edit: null })
  })

  it('splits in-loop image tools into SEPARATE generate / edit base→cap pairs (no max collapse)', () => {
    const p = modelImagePricing(
      mi({
        imageToolBaseMicroUsdc: 80000,
        imageToolRateMicroUsdc: 320000, // raised cap (2048²/high → 4× area × … )
        imageEditToolBaseMicroUsdc: 120000,
        imageEditToolRateMicroUsdc: 480000,
      }),
    )
    expect(p.generate).toEqual({
      baseMicroUsdc: 80000,
      maxMicroUsdc: 320000,
      free: false,
      kind: 'tool',
    })
    expect(p.edit).toEqual({
      baseMicroUsdc: 120000,
      maxMicroUsdc: 480000,
      free: false,
      kind: 'tool',
    })
  })

  it('a tool at the default 1024²/medium ceiling yields base == max (single price, no range)', () => {
    const p = modelImagePricing(
      mi({ imageToolBaseMicroUsdc: 80000, imageToolRateMicroUsdc: 80000 }),
    )
    expect(p.generate).toEqual({
      baseMicroUsdc: 80000,
      maxMicroUsdc: 80000,
      free: false,
      kind: 'tool',
    })
  })

  it('clamps the base to the cap for a SUB-standard ceiling (cap < base, e.g. max_quality: low)', () => {
    // image_rate $0.08 but max_quality: low → Factor 0.25 → cap 20000 < base
    // 80000. A 1024²-standard image isn't producible, so the displayed price is
    // the cap (the true ceiling), not the higher notional base.
    const p = modelImagePricing(
      mi({ imageToolBaseMicroUsdc: 80000, imageToolRateMicroUsdc: 20000 }),
    )
    expect(p.generate).toEqual({
      baseMicroUsdc: 20000,
      maxMicroUsdc: 20000,
      free: false,
      kind: 'tool',
    })
  })

  it('falls back to the cap as base for a pre-base node (no base field on the wire)', () => {
    const p = modelImagePricing(mi({ imageToolRateMicroUsdc: 1500 }))
    expect(p.generate).toEqual({
      baseMicroUsdc: 1500,
      maxMicroUsdc: 1500,
      free: false,
      kind: 'tool',
    })
    expect(p.edit).toBeNull()
  })

  it('reads a dedicated route as a non-range base, and a served 0-rate route as free', () => {
    const p = modelImagePricing(
      mi({ imageRateMicroUsdc: 40000, servesImageGen: true, servesImageEdit: true }),
    )
    expect(p.generate).toEqual({
      baseMicroUsdc: 40000,
      maxMicroUsdc: 40000,
      free: false,
      kind: 'route',
    })
    expect(p.edit).toEqual({ baseMicroUsdc: 0, maxMicroUsdc: 0, free: true, kind: 'route' }) // served, no rate → free
  })

  it('prices a pinned dedicated route at its DEFAULT size, not the ÷4 unit rate', () => {
    // The xAI shape: image_rate is the per-1024² unit ($0.0055) and
    // default_size == max_size == 2k, so every request costs 4× that. The
    // headline must be the $0.022 the caller actually pays, as a single price.
    const p = modelImagePricing(
      mi({
        imageRateMicroUsdc: 5500,
        imageDefaultMicroUsdc: 22000,
        imageCapMicroUsdc: 22000,
        servesImageGen: true,
        servesImageEdit: true,
        imageEditRateMicroUsdc: 5500,
        imageEditDefaultMicroUsdc: 22000,
        imageEditCapMicroUsdc: 22000,
      }),
    )
    expect(p.generate).toEqual({
      baseMicroUsdc: 22000,
      maxMicroUsdc: 22000,
      free: false,
      kind: 'route',
    })
    expect(p.edit).toEqual({
      baseMicroUsdc: 22000,
      maxMicroUsdc: 22000,
      free: false,
      kind: 'route',
    })
  })

  it('shows a default→cap RANGE when the route ceiling sits above its default', () => {
    const p = modelImagePricing(
      mi({
        imageRateMicroUsdc: 5500,
        imageDefaultMicroUsdc: 5500,
        imageCapMicroUsdc: 88000,
        servesImageGen: true,
      }),
    )
    expect(p.generate).toEqual({
      baseMicroUsdc: 5500,
      maxMicroUsdc: 88000,
      free: false,
      kind: 'route',
    })
  })

  it('treats an absent route cap as UNCAPPED (single price), not a ceiling at the default', () => {
    // Only a default is advertised: the operator fills an omitted size but sets
    // no max, so the caller can still ask for more and pay more. Quoting the
    // default as a ceiling would be a lie, so it collapses to one price.
    const p = modelImagePricing(
      mi({ imageRateMicroUsdc: 5500, imageDefaultMicroUsdc: 22000, servesImageGen: true }),
    )
    expect(p.generate).toEqual({
      baseMicroUsdc: 22000,
      maxMicroUsdc: 22000,
      free: false,
      kind: 'route',
    })
  })

  it('clamps a route representative price to a cap below it', () => {
    const p = modelImagePricing(
      mi({
        imageRateMicroUsdc: 40000,
        imageDefaultMicroUsdc: 40000,
        imageCapMicroUsdc: 10000,
        servesImageGen: true,
      }),
    )
    expect(p.generate).toEqual({
      baseMicroUsdc: 10000,
      maxMicroUsdc: 10000,
      free: false,
      kind: 'route',
    })
  })

  it('falls back to the raw rate on a pre-field node (no default/cap on the wire)', () => {
    const p = modelImagePricing(mi({ imageRateMicroUsdc: 40000, servesImageGen: true }))
    expect(p.generate).toEqual({
      baseMicroUsdc: 40000,
      maxMicroUsdc: 40000,
      free: false,
      kind: 'route',
    })
  })

  it('prefers the dedicated route over the in-loop tool when a mode exposes both', () => {
    const p = modelImagePricing(
      mi({
        imageRateMicroUsdc: 40000,
        servesImageGen: true,
        imageToolBaseMicroUsdc: 80000,
        imageToolRateMicroUsdc: 320000,
      }),
    )
    // Dedicated base wins; the tool base/cap is not surfaced for that mode.
    expect(p.generate).toEqual({
      baseMicroUsdc: 40000,
      maxMicroUsdc: 40000,
      free: false,
      kind: 'route',
    })
  })
})

describe('modelInfoAcceptsImageInput', () => {
  const info = (partial: Partial<ModelInfo>): ModelInfo => ({
    inputModalities: ['text'],
    outputModalities: ['text'],
    ...partial,
  })

  it('is permissive when the model is unknown/unprobed', () => {
    expect(modelInfoAcceptsImageInput(null)).toBe(true)
    expect(modelInfoAcceptsImageInput(undefined)).toBe(true)
  })

  it('is permissive when input modalities are undeclared (empty)', () => {
    expect(modelInfoAcceptsImageInput(info({ inputModalities: [] }))).toBe(true)
  })

  it('accepts images for a vision model (image input modality)', () => {
    expect(modelInfoAcceptsImageInput(info({ inputModalities: ['text', 'image'] }))).toBe(true)
  })

  it('accepts images for an image-edit model (needs a seed), even without an image modality', () => {
    expect(
      modelInfoAcceptsImageInput(
        info({ inputModalities: ['text'], outputModalities: ['image'], servesImageEdit: true }),
      ),
    ).toBe(true)
  })

  it('rejects images for a text-only model', () => {
    expect(modelInfoAcceptsImageInput(info({ inputModalities: ['text'] }))).toBe(false)
  })

  it('rejects images for an image-generation-only model (no image input, no edit)', () => {
    expect(
      modelInfoAcceptsImageInput(
        info({ inputModalities: ['text'], outputModalities: ['image'], servesImageGen: true }),
      ),
    ).toBe(false)
  })
})

describe('modelIdentityKey', () => {
  const info = (partial: Partial<ModelInfo>): ModelInfo => ({
    inputModalities: ['text'],
    outputModalities: ['text'],
    ...partial,
  })

  it('prefers the weights digest (proof) over a declared source', () => {
    expect(
      modelIdentityKey('glm-5.2', info({ weightsDigest: 'abc123', source: 'hf:zai-org/GLM-5.2' })),
    ).toBe('digest:abc123')
  })

  it('falls back to the scheme-stripped, lowercased source repo when no digest', () => {
    expect(modelIdentityKey('glm-5.2', info({ source: 'hf:zai-org/GLM-5.2' }))).toBe(
      'src:zai-org/glm-5.2',
    )
  })

  it('unifies a hosted alias with a passthrough peer spelling the repo as the wire id', () => {
    // The real case: z.ai hosted "glm-5.2" (source filled from the frontier HF
    // repo) and an OpenRouter passthrough advertising "zai-org/GLM-5.2".
    const hosted = modelIdentityKey('glm-5.2', info({ source: 'hf:zai-org/GLM-5.2' }))
    const passthrough = modelIdentityKey('zai-org/GLM-5.2', info({ source: 'hf:zai-org/GLM-5.2' }))
    expect(hosted).toBe(passthrough)
  })

  it('strips an @revision so operators pinning different commits still unify', () => {
    expect(modelIdentityKey('a', info({ source: 'hf:zai-org/GLM-5.2@deadbeef' }))).toBe(
      modelIdentityKey('b', info({ source: 'hf:zai-org/GLM-5.2' })),
    )
  })

  it('falls back to the raw wire id when neither digest nor source is present', () => {
    expect(modelIdentityKey('mystery-model', info({}))).toBe('id:mystery-model')
    expect(modelIdentityKey('mystery-model', null)).toBe('id:mystery-model')
  })

  it('namespaces the tiers so they cannot collide', () => {
    // A bare wire id that happens to equal another model's repo/digest string
    // must NOT unify with it.
    expect(modelIdentityKey('zai-org/GLM-5.2', info({}))).not.toBe(
      modelIdentityKey('glm-5.2', info({ source: 'hf:zai-org/GLM-5.2' })),
    )
    expect(modelIdentityKey('abc123', info({}))).not.toBe(
      modelIdentityKey('x', info({ weightsDigest: 'abc123' })),
    )
  })

  it('does not bucket a digest-bearing operator with a source-only peer', () => {
    const proven = modelIdentityKey('glm-5.2', info({ weightsDigest: 'abc123' }))
    const claimed = modelIdentityKey('glm-5.2', info({ source: 'hf:zai-org/GLM-5.2' }))
    expect(proven).not.toBe(claimed)
  })

  it('falls back to the frontier canonical for a closed model with no source', () => {
    // grok has no HF repo, so the node advertises canonicalId instead of source.
    // Two spellings advertising the same canonical unify.
    const bare = modelIdentityKey('grok-4.5', info({ canonicalId: 'xai/grok-4.5' }))
    const qualified = modelIdentityKey('x-ai/grok-4.5', info({ canonicalId: 'xai/grok-4.5' }))
    expect(bare).toBe('canonical:xai/grok-4.5')
    expect(bare).toBe(qualified)
  })

  it('prefers a declared source over the canonical tier', () => {
    // A sourced model's canonical IS its repo; identity must key on source, not
    // dilute into the weaker canonical tier.
    expect(
      modelIdentityKey(
        'glm-5.2',
        info({ source: 'hf:zai-org/GLM-5.2', canonicalId: 'zai/glm-5.2' }),
      ),
    ).toBe('src:zai-org/glm-5.2')
  })
})
