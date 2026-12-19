import { describe, expect, it } from 'vitest'

import { ZS_IMAGE_EDIT_TOOL, ZS_IMAGE_GENERATION_TOOL } from '../stream/image-tool-budget'
import {
  ZS_IMAGE_SEARCH_TOOL,
  ZS_WEB_READ_TOOL,
  ZS_WEB_SEARCH_TOOL,
} from '../stream/web-search-toggle'
import type { ZsBuiltinToolEntry, ModelInfo } from '../stream/operator-details'
import { estimateMaxSpendMicroUsdc } from './max-spend'
import { DEFAULT_TOOL_HEADROOM_PER_ITERATION } from '../stream/reserve-sizing'
import { deriveComposerReserveInputs, estimateTurnMaxSpendMicroUsdc } from './use-low-balance'
import type { Tool } from '@modelcontextprotocol/client'
import { curateVendorTools, toolsArrayBytes } from '../connectors/chat-definitions'
import { zerosignalDocsToolDefinition } from '../docs-corpus/docs-retrieval'
import { BOUND_VERSION_1, BOUND_VERSION_2, inputTokenBoundVersion } from '../stream/reserve-sizing'

// --- fixtures ---------------------------------------------------------------

function tool(type: string): ZsBuiltinToolEntry {
  return { type }
}

const GEN_TOOL = tool(ZS_IMAGE_GENERATION_TOOL)
const EDIT_TOOL = tool(ZS_IMAGE_EDIT_TOOL)
const WEB_SEARCH = tool(ZS_WEB_SEARCH_TOOL)
const WEB_READ = tool(ZS_WEB_READ_TOOL)
const IMAGE_SEARCH = tool(ZS_IMAGE_SEARCH_TOOL)
// An advertised tool that is neither image-priced nor a gated web tool — it
// always rides while the model supports tools. Stands in for "some other
// operator tool" so the generic-rides assertions don't depend on web-tool state.
const GENERIC_TOOL = tool('zs_some_other_tool')

/** A text chat model that publishes both in-loop image-tool rates. */
const chatWithImageTools: ModelInfo = {
  inputModalities: ['text'],
  outputModalities: ['text'],
  imageToolRateMicroUsdc: 50_000,
  imageEditToolRateMicroUsdc: 30_000,
}

/** A dedicated image-OUTPUT model served on the gen route at a positive rate. */
const dedicatedImageModel: ModelInfo = {
  inputModalities: ['text'],
  outputModalities: ['image'],
  imageRateMicroUsdc: 200_000,
}

describe('deriveComposerReserveInputs — zerosignal_docs tool', () => {
  const textModel: ModelInfo = {
    inputModalities: ['text'],
    outputModalities: ['text'],
    inputUsdPer1m: 0.3,
    outputUsdPer1m: 0.9,
    toolUse: true,
  }

  it('carriesTools false when only the client-executed docs tool is offered', () => {
    const got = deriveComposerReserveInputs({
      modelInfo: textModel,
      builtinTools: [],
      maxImages: 0,
      webSearchEnabled: false,
      docsToolEnabled: true,
    })
    // The docs function tool rides the wire, but WE execute it and re-issue a
    // fresh request that is measured and paid for on its own — nothing grows on
    // the serving side inside this reserve. Counting it escrowed
    // max_tool_iterations x tool_headroom_per_iteration (80,000 tokens at the
    // node's defaults) for a loop that cannot run, and disagreed with both the
    // proxy and the real reserve, which use
    // bodyDrivesServerSideToolGrowth.
    expect(got.carriesTools).toBe(false)
    expect(got.image).toBeNull()
  })

  it('carriesTools false when the docs tool is toggled off and no other tools ride', () => {
    const got = deriveComposerReserveInputs({
      modelInfo: textModel,
      builtinTools: [],
      maxImages: 0,
      webSearchEnabled: false,
      docsToolEnabled: false,
    })
    expect(got.carriesTools).toBe(false)
  })

  it('does not offer the docs tool for a non-tool model even when enabled', () => {
    const got = deriveComposerReserveInputs({
      modelInfo: { ...textModel, toolUse: false },
      builtinTools: [],
      maxImages: 0,
      webSearchEnabled: false,
      docsToolEnabled: true,
    })
    expect(got.carriesTools).toBe(false)
  })
})

describe('deriveComposerReserveInputs — in-loop image tools', () => {
  it('budget 0 (Off): no image term; carriesTools follows the non-image tools', () => {
    // Operator advertises a generic tool + both image tools; budget Off.
    const withGeneric = deriveComposerReserveInputs({
      modelInfo: chatWithImageTools,
      builtinTools: [GENERIC_TOOL, GEN_TOOL, EDIT_TOOL],
      maxImages: 0,
      webSearchEnabled: true,
      docsToolEnabled: false,
    })
    expect(withGeneric.producesImage).toBe(false)
    expect(withGeneric.image).toBeNull() // image tools unbudgeted → dropped
    expect(withGeneric.carriesTools).toBe(true) // the generic tool still rides
  })

  it('budget 0 with ONLY image tools advertised: carriesTools false AND image null', () => {
    const got = deriveComposerReserveInputs({
      modelInfo: chatWithImageTools,
      builtinTools: [GEN_TOOL, EDIT_TOOL],
      maxImages: 0,
      webSearchEnabled: true,
      docsToolEnabled: false,
    })
    expect(got.carriesTools).toBe(false)
    expect(got.image).toBeNull()
  })

  it('budget 1: one entry per offered tool at that tool’s own rate', () => {
    const got = deriveComposerReserveInputs({
      modelInfo: chatWithImageTools,
      builtinTools: [GEN_TOOL, EDIT_TOOL],
      maxImages: 1,
      webSearchEnabled: true,
      docsToolEnabled: false,
    })
    expect(got.carriesTools).toBe(true)
    expect(got.image?.perTool).toEqual([
      { perImageMicroUsdc: 50_000, images: 1 },
      { perImageMicroUsdc: 30_000, images: 1 },
    ])
  })

  it('budget 8: budget scales each offered tool independently', () => {
    const got = deriveComposerReserveInputs({
      modelInfo: chatWithImageTools,
      builtinTools: [GEN_TOOL, EDIT_TOOL],
      maxImages: 8,
      webSearchEnabled: true,
      docsToolEnabled: false,
    })
    expect(got.image?.perTool).toEqual([
      { perImageMicroUsdc: 50_000, images: 8 },
      { perImageMicroUsdc: 30_000, images: 8 },
    ])
  })

  it('only the operator-advertised image tools are priced', () => {
    // Model publishes both rates, but the operator advertises only gen.
    const got = deriveComposerReserveInputs({
      modelInfo: chatWithImageTools,
      builtinTools: [GEN_TOOL],
      maxImages: 4,
      webSearchEnabled: true,
      docsToolEnabled: false,
    })
    expect(got.image?.perTool).toEqual([{ perImageMicroUsdc: 50_000, images: 4 }])
  })

  it('an unpriced image tool is not offered even when advertised + budgeted', () => {
    const genOnlyRate: ModelInfo = {
      inputModalities: ['text'],
      outputModalities: ['text'],
      imageToolRateMicroUsdc: 50_000,
      // no edit-tool rate → edit not offered despite being advertised
    }
    const got = deriveComposerReserveInputs({
      modelInfo: genOnlyRate,
      builtinTools: [GEN_TOOL, EDIT_TOOL],
      maxImages: 4,
      webSearchEnabled: true,
      docsToolEnabled: false,
    })
    expect(got.image?.perTool).toEqual([{ perImageMicroUsdc: 50_000, images: 4 }])
  })

  it('toolUse === false suppresses ALL tools: carriesTools false, image null', () => {
    const noTools: ModelInfo = { ...chatWithImageTools, toolUse: false }
    const got = deriveComposerReserveInputs({
      modelInfo: noTools,
      builtinTools: [GENERIC_TOOL, GEN_TOOL, EDIT_TOOL],
      maxImages: 8,
      webSearchEnabled: true,
      docsToolEnabled: false,
    })
    expect(got.carriesTools).toBe(false)
    expect(got.image).toBeNull()
  })

  it('operator advertising no builtin tools: carriesTools false', () => {
    const got = deriveComposerReserveInputs({
      modelInfo: chatWithImageTools,
      builtinTools: [],
      maxImages: 8,
      webSearchEnabled: true,
      docsToolEnabled: false,
    })
    expect(got.carriesTools).toBe(false)
    expect(got.image).toBeNull()
  })
})

describe('deriveComposerReserveInputs — web search toggle', () => {
  it('web-only tools + web search ON: carriesTools true (headroom term rides)', () => {
    const got = deriveComposerReserveInputs({
      modelInfo: chatWithImageTools,
      builtinTools: [WEB_SEARCH, WEB_READ, IMAGE_SEARCH],
      maxImages: 0,
      webSearchEnabled: true,
      docsToolEnabled: false,
    })
    expect(got.carriesTools).toBe(true)
    expect(got.image).toBeNull()
  })

  it('web-only tools + web search OFF: carriesTools false — mirrors the shrunken escrow', () => {
    // All three outbound-web tools drop; nothing else is advertised, so the
    // wire carries no tools and the tool-loop headroom term must not enter.
    const got = deriveComposerReserveInputs({
      modelInfo: chatWithImageTools,
      builtinTools: [WEB_SEARCH, WEB_READ, IMAGE_SEARCH],
      maxImages: 0,
      webSearchEnabled: false,
      docsToolEnabled: false,
    })
    expect(got.carriesTools).toBe(false)
    expect(got.image).toBeNull()
  })

  it('web search OFF leaves non-web tools riding: a generic tool still carries', () => {
    const got = deriveComposerReserveInputs({
      modelInfo: chatWithImageTools,
      builtinTools: [WEB_SEARCH, GENERIC_TOOL],
      maxImages: 0,
      webSearchEnabled: false,
      docsToolEnabled: false,
    })
    expect(got.carriesTools).toBe(true)
  })

  it('web search OFF does not touch the image term', () => {
    const got = deriveComposerReserveInputs({
      modelInfo: chatWithImageTools,
      builtinTools: [WEB_SEARCH, GEN_TOOL],
      maxImages: 4,
      webSearchEnabled: false,
      docsToolEnabled: false,
    })
    // Web tool dropped, but the budgeted+priced image tool still prices.
    expect(got.image?.perTool).toEqual([{ perImageMicroUsdc: 50_000, images: 4 }])
    expect(got.carriesTools).toBe(true)
  })
})

describe('deriveComposerReserveInputs — dedicated image-output models', () => {
  it('prices one image at the dedicated rate; carriesTools false; budget-independent', () => {
    const atBudget8 = deriveComposerReserveInputs({
      modelInfo: dedicatedImageModel,
      builtinTools: [GEN_TOOL, EDIT_TOOL],
      maxImages: 8,
      webSearchEnabled: true,
      docsToolEnabled: false,
    })
    const atBudget0 = deriveComposerReserveInputs({
      modelInfo: dedicatedImageModel,
      builtinTools: [],
      maxImages: 0,
      webSearchEnabled: true,
      docsToolEnabled: false,
    })
    expect(atBudget8.producesImage).toBe(true)
    expect(atBudget8.carriesTools).toBe(false)
    expect(atBudget8.image?.perTool).toEqual([{ perImageMicroUsdc: 200_000, images: 1 }])
    // The Settings budget does not touch the dedicated path.
    expect(atBudget0.image?.perTool).toEqual([{ perImageMicroUsdc: 200_000, images: 1 }])
  })

  it('takes the worst of the served gen / edit rates at n=1', () => {
    const dualRoute: ModelInfo = {
      inputModalities: ['text', 'image'],
      outputModalities: ['image'],
      imageRateMicroUsdc: 200_000,
      imageEditRateMicroUsdc: 350_000,
    }
    const got = deriveComposerReserveInputs({
      modelInfo: dualRoute,
      builtinTools: [],
      maxImages: 1,
      webSearchEnabled: true,
      docsToolEnabled: false,
    })
    expect(got.image?.perTool).toEqual([{ perImageMicroUsdc: 350_000, images: 1 }])
  })

  it('prices the DEFAULT, not the raw rate, when the operator declares one', () => {
    // grok-imagine as it really is on MainNet (2026-08-04): rate 15_000, default
    // 60_000. The client always requests unsized (`size: ''`), so the default is
    // what the turn costs — and the node was observed reserving 66_000 (default
    // grossed up by the 10% fee), never 16_500.
    const grokLive: ModelInfo = {
      inputModalities: ['text', 'image'],
      outputModalities: ['image'],
      imageRateMicroUsdc: 15_000,
      imageEditRateMicroUsdc: 15_000,
      imageDefaultMicroUsdc: 60_000,
      imageEditDefaultMicroUsdc: 60_000,
      imageCapMicroUsdc: 60_000,
      imageEditCapMicroUsdc: 60_000,
      servesImageGen: true,
      servesImageEdit: true,
    }
    const got = deriveComposerReserveInputs({
      modelInfo: grokLive,
      builtinTools: [],
      maxImages: 1,
      webSearchEnabled: false,
      docsToolEnabled: false,
    })
    expect(got.image?.perTool).toEqual([{ perImageMicroUsdc: 60_000, images: 1 }])
  })

  it('clamps to the cap but does not RESERVE the cap when they diverge', () => {
    // z-image-turbo: default 50_000 against a 16x cap of 800_000. The node
    // reserved the default (55_000 grossed up), so reserving the cap would
    // over-price the turn by 16x and lock the model for nearly everyone.
    const zTurboLive: ModelInfo = {
      inputModalities: ['text'],
      outputModalities: ['image'],
      outputUsdPer1m: 5,
      imageRateMicroUsdc: 50_000,
      imageDefaultMicroUsdc: 50_000,
      imageCapMicroUsdc: 800_000,
      servesImageGen: true,
    }
    const got = deriveComposerReserveInputs({
      modelInfo: zTurboLive,
      builtinTools: [],
      maxImages: 1,
      webSearchEnabled: false,
      docsToolEnabled: false,
    })
    expect(got.image?.perTool).toEqual([{ perImageMicroUsdc: 50_000, images: 1 }])
  })

  it('a free (0-rate) dedicated route contributes no image cost', () => {
    const freeRoute: ModelInfo = {
      inputModalities: ['text'],
      outputModalities: ['image'],
      servesImageGen: true, // served but free (0 rate, dropped on the wire)
    }
    const got = deriveComposerReserveInputs({
      modelInfo: freeRoute,
      builtinTools: [],
      maxImages: 1,
      webSearchEnabled: true,
      docsToolEnabled: false,
    })
    expect(got.producesImage).toBe(true)
    expect(got.image).toBeNull()
  })
})

describe('deriveComposerReserveInputs — no model', () => {
  it('null model: a generic advertised tool still rides; image tools drop (no rate)', () => {
    // With no ModelInfo there are no image-tool rates, so the image tools filter
    // out (unpriced); a generic non-image tool still counts as carried.
    const got = deriveComposerReserveInputs({
      modelInfo: null,
      builtinTools: [GENERIC_TOOL, GEN_TOOL],
      maxImages: 8,
      webSearchEnabled: true,
      docsToolEnabled: false,
    })
    expect(got.producesImage).toBe(false)
    expect(got.carriesTools).toBe(true)
    expect(got.image).toBeNull()
  })
})

describe('estimateTurnMaxSpendMicroUsdc', () => {
  // The composer's estimate, extracted from the hook so the picker's
  // affordability floor can price a FRESH turn through the same terms (see
  // chat/model-affordability.ts). These pin that the extraction composes
  // `deriveComposerReserveInputs` with `estimateMaxSpendMicroUsdc` exactly as
  // the hook did.
  const toolCapable: ModelInfo = {
    ...chatWithImageTools,
    inputUsdPer1m: 1,
    outputUsdPer1m: 5,
    contextWindow: 128_000,
    maxOutputTokens: 4096,
    maxToolIterations: 20,
    toolHeadroomPerIteration: 4000,
  }

  it('composes the reserve inputs with the max-spend estimator (in-loop path)', () => {
    const params = {
      modelInfo: toolCapable,
      builtinTools: [GEN_TOOL, WEB_SEARCH],
      maxImages: 4,
      webSearchEnabled: true,
      docsToolEnabled: false,
      inputTokens: 12_000,
      maxOutputTokens: 4096,
      feeBps: 200,
    }
    const { carriesTools, image } = deriveComposerReserveInputs(params)
    expect(estimateTurnMaxSpendMicroUsdc(params)).toBe(
      estimateMaxSpendMicroUsdc({
        inputTokens: 12_000,
        maxOutputTokens: 4096,
        contextWindow: 128_000,
        carriesTools,
        maxToolIterations: 20,
        toolHeadroomPerIteration: 4000,
        inputUsdPer1m: 1,
        outputUsdPer1m: 5,
        protocolFeeBps: 200,
        image,
      }),
    )
  })

  // The preview sizes with the node's own headroom, and reads 0 as the
  // default, as the SDK's reserve does.
  it('previews with the node’s advertised tool headroom', () => {
    const at = (toolHeadroomPerIteration: number) =>
      estimateTurnMaxSpendMicroUsdc({
        modelInfo: { ...toolCapable, toolHeadroomPerIteration },
        builtinTools: [WEB_SEARCH],
        maxImages: 4,
        webSearchEnabled: true,
        docsToolEnabled: false,
        inputTokens: 12_000,
        maxOutputTokens: 4096,
        feeBps: 200,
      })
    expect(at(1000)).toBeLessThan(at(4000))
    expect(at(0)).toBe(at(4000))
  })

  it('zeroes the token counts AND rates on the dedicated image path', () => {
    const got = estimateTurnMaxSpendMicroUsdc({
      modelInfo: { ...dedicatedImageModel, inputUsdPer1m: 1, outputUsdPer1m: 5 },
      builtinTools: [GEN_TOOL],
      maxImages: 8,
      webSearchEnabled: true,
      docsToolEnabled: false,
      inputTokens: 50_000,
      maxOutputTokens: 4096,
      feeBps: 0,
    })
    // Exactly one image at the route's own rate — no token term rides along,
    // and the in-loop budget of 8 never applies to `/v1/images/*`.
    expect(got).toBe(200_000n)
  })

  it('falls back to the proxy per-iteration headroom when the model omits it', () => {
    const noHeadroom: ModelInfo = { ...toolCapable, toolHeadroomPerIteration: undefined }
    const params = {
      modelInfo: noHeadroom,
      builtinTools: [GENERIC_TOOL],
      maxImages: 0,
      webSearchEnabled: false,
      docsToolEnabled: false,
      inputTokens: 0,
      maxOutputTokens: 4096,
      feeBps: 0,
    }
    expect(estimateTurnMaxSpendMicroUsdc(params)).toBe(
      estimateMaxSpendMicroUsdc({
        inputTokens: 0,
        maxOutputTokens: 4096,
        contextWindow: 128_000,
        carriesTools: true,
        maxToolIterations: 20,
        toolHeadroomPerIteration: DEFAULT_TOOL_HEADROOM_PER_ITERATION,
        inputUsdPer1m: 1,
        outputUsdPer1m: 5,
        protocolFeeBps: 0,
        image: null,
      }),
    )
  })
})

// --- connector tools: estimate ↔ reserve lockstep ----------------------------
// The estimate must see
// the tools[] the wire carries. The reserve's input bound counts every body
// byte (tools[] included) at 2 bytes per token, so the composer's connector
// term is checked against the bound itself, not against a restatement of it.
describe('connector tool definitions in the estimate', () => {
  const model: ModelInfo = {
    inputModalities: ['text'],
    outputModalities: ['text'],
    inputUsdPer1m: 1,
    outputUsdPer1m: 5,
    contextWindow: 128_000,
    maxOutputTokens: 4096,
  }
  const linearTools: Tool[] = [
    {
      name: 'list_issues',
      description: 'vendor prose '.repeat(40),
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'x'.repeat(200) },
          assignee: { type: ['string', 'null'] },
          limit: { type: 'number', maximum: 250 },
        },
      },
    },
    {
      name: 'get_issue',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    },
  ]
  const curated = curateVendorTools('linear', linearTools).tools
  const bytes = toolsArrayBytes(curated)
  const base = {
    modelInfo: model,
    builtinTools: [],
    maxImages: 0,
    webSearchEnabled: true,
    docsToolEnabled: true,
    maxOutputTokens: 4096,
    feeBps: 200,
  }

  it('adds ceil(bytes / 2) input tokens on a tool-capable text turn', () => {
    expect(
      deriveComposerReserveInputs({ ...base, connectorToolBytes: bytes }).clientToolInputTokens,
    ).toBe(Math.ceil(bytes / 2))
    expect(
      estimateTurnMaxSpendMicroUsdc({ ...base, connectorToolBytes: bytes, inputTokens: 10_000 }),
    ).toBe(estimateTurnMaxSpendMicroUsdc({ ...base, inputTokens: 10_000 + Math.ceil(bytes / 2) }))
  })

  it('rounds an odd byte count up, as the bound does, and counts for an unknown model', () => {
    expect(
      deriveComposerReserveInputs({ ...base, connectorToolBytes: 1 }).clientToolInputTokens,
    ).toBe(1)
    expect(
      deriveComposerReserveInputs({ ...base, modelInfo: null, connectorToolBytes: 4 })
        .clientToolInputTokens,
    ).toBe(2)
  })

  it('adds input tokens only: no tool-loop headroom, even when the model advertises it', () => {
    const looping = { ...model, maxToolIterations: 5, toolHeadroomPerIteration: 4000 }
    expect(
      deriveComposerReserveInputs({ ...base, modelInfo: looping, connectorToolBytes: bytes })
        .carriesTools,
    ).toBe(false)
    expect(
      estimateTurnMaxSpendMicroUsdc({
        ...base,
        modelInfo: looping,
        connectorToolBytes: bytes,
        inputTokens: 10_000,
      }),
    ).toBe(
      estimateTurnMaxSpendMicroUsdc({
        ...base,
        modelInfo: looping,
        inputTokens: 10_000 + Math.ceil(bytes / 2),
      }),
    )
  })

  it('adds nothing for a model without tool use or a dedicated image model', () => {
    for (const modelInfo of [{ ...model, toolUse: false }, dedicatedImageModel]) {
      expect(
        deriveComposerReserveInputs({ ...base, modelInfo, connectorToolBytes: bytes })
          .clientToolInputTokens,
      ).toBe(0)
    }
  })

  it('matches what the same definitions add to the reserve’s input bound', () => {
    // The reserve sizes the serialized plaintext the envelope seals.
    const round1 = (tools: unknown[] | undefined) =>
      JSON.stringify({
        model: 'm',
        input: [{ role: 'user', content: 'what is assigned to me?' }],
        stream: true,
        max_output_tokens: 4096,
        ...(tools ? { tools } : {}),
        reasoning: { summary: 'auto' },
      })
    const term = deriveComposerReserveInputs({
      ...base,
      connectorToolBytes: bytes,
    }).clientToolInputTokens
    const defs = curated.map((t) => t.definition)
    for (const version of [BOUND_VERSION_1, BOUND_VERSION_2]) {
      // The common case: tools[] already carries the docs tool.
      const withDocs =
        inputTokenBoundVersion(round1([zerosignalDocsToolDefinition, ...defs]), version) -
        inputTokenBoundVersion(round1([zerosignalDocsToolDefinition]), version)
      expect(Math.abs(withDocs - term)).toBeLessThanOrEqual(1)
      // Connectors alone: the `"tools":[]` key itself is the only extra.
      const alone =
        inputTokenBoundVersion(round1(defs), version) -
        inputTokenBoundVersion(round1(undefined), version)
      expect(alone - term).toBeGreaterThanOrEqual(0)
      expect(alone - term).toBeLessThanOrEqual(6)
    }
  })
})
