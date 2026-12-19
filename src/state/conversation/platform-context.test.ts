import { describe, expect, it } from 'vitest'

import {
  ZEROSIGNAL_PLATFORM_SECTION,
  ZEROSIGNAL_PLATFORM_SECTION_WITH_DOCS,
  renderActiveModelSection,
} from './platform-context.ts'
import type { ActiveOperatorBinding } from '../../operators/active-binding.ts'
import type { ModelInfo } from '../../stream/operator-details.ts'

function binding(overrides: {
  modelId?: string
  modelInfo?: ModelInfo | null
  contextWindow?: number | null
  maxOutputTokens?: number | null
  inputModalities?: string[]
  outputModalities?: string[]
}): ActiveOperatorBinding {
  return {
    operatorId: 1n,
    nodeId: 0n,
    modelId: overrides.modelId ?? 'test-model',
    baseUrl: 'http://test.invalid',
    contextWindow: overrides.contextWindow ?? null,
    maxOutputTokens: overrides.maxOutputTokens ?? null,
    outputModalities: overrides.outputModalities ?? [],
    inputModalities: overrides.inputModalities ?? [],
    modelInfo: overrides.modelInfo ?? null,
  }
}

const fullInfo: ModelInfo = {
  inputModalities: ['text', 'image'],
  outputModalities: ['text'],
  contextWindow: 262_144,
  maxOutputTokens: 32_768,
  inputUsdPer1m: 0.3,
  outputUsdPer1m: 0.9,
  reasoning: { supported: true },
  toolUse: true,
  tags: ['nsfw', 'uncensored', 'code'],
}

describe('ZEROSIGNAL_PLATFORM_SECTION', () => {
  it('is wrapped in the platform delimiters', () => {
    expect(ZEROSIGNAL_PLATFORM_SECTION.startsWith('<zerosignal_platform>')).toBe(true)
    expect(ZEROSIGNAL_PLATFORM_SECTION.endsWith('</zerosignal_platform>')).toBe(true)
  })

  it('states the core identity + payment facts and the capability redirect', () => {
    expect(ZEROSIGNAL_PLATFORM_SECTION).toMatch(/privacy-first/i)
    expect(ZEROSIGNAL_PLATFORM_SECTION).toMatch(/Algorand/)
    expect(ZEROSIGNAL_PLATFORM_SECTION).toMatch(/model picker or Auto mode/)
    // Payment currency must be explicit (USDC, USD-priced) — a vague "paid on
    // Algorand" let the model hallucinate ALGO as the payment asset.
    expect(ZEROSIGNAL_PLATFORM_SECTION).toMatch(/USDC/)
    expect(ZEROSIGNAL_PLATFORM_SECTION).toMatch(/plain US dollars/)
  })

  it('grounds sign-in in passkeys — no email/password/PII at signup', () => {
    // Passkey auth is the privacy lynchpin; its absence let models invent
    // conventional email/password signup flows.
    expect(ZEROSIGNAL_PLATFORM_SECTION).toMatch(/passkey/i)
    expect(ZEROSIGNAL_PLATFORM_SECTION).toMatch(/no email, no password/)
  })

  it('scopes on-chain data to payments only — conversations never on-chain', () => {
    // Guards against the "all transactions happen on the blockchain" reading
    // that implies prompts/conversations are on-chain. Only payments touch it.
    expect(ZEROSIGNAL_PLATFORM_SECTION).toMatch(/only thing ever recorded on-chain/)
    expect(ZEROSIGNAL_PLATFORM_SECTION).toMatch(
      /[Pp]rompts and conversations are never written to the blockchain/,
    )
    expect(ZEROSIGNAL_PLATFORM_SECTION).toMatch(/never\s+stored on ZeroSignal servers/)
    expect(ZEROSIGNAL_PLATFORM_SECTION).toMatch(/sent only to the independent operator/)
  })

  it('the base variant does not mention the docs tool (sent when it is not offered)', () => {
    expect(ZEROSIGNAL_PLATFORM_SECTION).not.toMatch(/document/i)
    expect(ZEROSIGNAL_PLATFORM_SECTION).not.toMatch(/zerosignal_docs/)
  })
})

describe('ZEROSIGNAL_PLATFORM_SECTION_WITH_DOCS', () => {
  it('is the base variant plus a zerosignal_docs pointer, still delimiter-wrapped', () => {
    expect(ZEROSIGNAL_PLATFORM_SECTION_WITH_DOCS.startsWith('<zerosignal_platform>')).toBe(true)
    expect(ZEROSIGNAL_PLATFORM_SECTION_WITH_DOCS.endsWith('</zerosignal_platform>')).toBe(true)
    expect(ZEROSIGNAL_PLATFORM_SECTION_WITH_DOCS).toMatch(/zerosignal_docs/)
  })

  it('preserves the base body verbatim (differs only by the appended pointer)', () => {
    // The base bytes must not drift — the docs variant is the base with one
    // paragraph inserted before the closing tag.
    const baseBody = ZEROSIGNAL_PLATFORM_SECTION.replace(/\n<\/zerosignal_platform>$/, '')
    expect(ZEROSIGNAL_PLATFORM_SECTION_WITH_DOCS.startsWith(baseBody)).toBe(true)
  })

  it('is byte-stable across reads', () => {
    expect(ZEROSIGNAL_PLATFORM_SECTION_WITH_DOCS).toBe(ZEROSIGNAL_PLATFORM_SECTION_WITH_DOCS)
    expect(ZEROSIGNAL_PLATFORM_SECTION_WITH_DOCS.length).toBeGreaterThan(
      ZEROSIGNAL_PLATFORM_SECTION.length,
    )
  })
})

describe('renderActiveModelSection', () => {
  it('renders every declared field in deterministic order with environment framing', () => {
    const section = renderActiveModelSection(
      binding({
        modelId: 'qwen3-vl-30b',
        modelInfo: fullInfo,
        contextWindow: 262_144,
        maxOutputTokens: 32_768,
        inputModalities: ['text', 'image'],
        outputModalities: ['text'],
      }),
    )
    expect(section).toBe(
      '<active_model>\n' +
        'This interface reports the active model as `qwen3-vl-30b`, declared by its operator with the following capabilities:\n' +
        '- Input: text, image\n' +
        '- Output: text\n' +
        '- Context window: 262,144 tokens\n' +
        '- Max output: 32,768 tokens\n' +
        '- Capabilities: vision, reasoning, tools\n' +
        '- Declared price: $0.30 per 1M input tokens, $0.90 per 1M output tokens\n' +
        '</active_model>',
    )
  })

  it('never emits content-classification tags (nsfw/uncensored/code) into the wire', () => {
    const section = renderActiveModelSection(
      binding({ modelInfo: fullInfo, inputModalities: ['text', 'image'] }),
    )
    expect(section).not.toMatch(/nsfw/i)
    expect(section).not.toMatch(/uncensored/i)
    // 'code' as a classification tag must not appear as a capability label.
    expect(section).not.toMatch(/Capabilities:[^\n]*code/)
  })

  it('uses environment framing and the word "declared", never identity assertion', () => {
    const section = renderActiveModelSection(binding({ modelInfo: fullInfo }))
    expect(section).toMatch(/This interface reports the active model as/)
    expect(section).toMatch(/declared/)
    expect(section).not.toMatch(/you are/i)
  })

  it('omits lines whose declared data is missing', () => {
    const section = renderActiveModelSection(
      binding({
        modelId: 'sparse',
        // No modalities, window, rates — only tool use declared.
        modelInfo: { inputModalities: [], outputModalities: [], toolUse: true },
      }),
    )
    expect(section).toBe(
      '<active_model>\n' +
        'This interface reports the active model as `sparse`, declared by its operator with the following capabilities:\n' +
        '- Capabilities: tools\n' +
        '</active_model>',
    )
  })

  it('returns null when there is no declared model info', () => {
    expect(renderActiveModelSection(binding({ modelInfo: null }))).toBeNull()
  })

  it('is deterministic — identical output across repeated calls', () => {
    const b = binding({ modelId: 'qwen3-vl-30b', modelInfo: fullInfo, contextWindow: 262_144 })
    expect(renderActiveModelSection(b)).toBe(renderActiveModelSection(b))
  })

  it('groups large token counts without locale dependence', () => {
    const section = renderActiveModelSection(
      binding({
        modelInfo: {
          inputModalities: ['text'],
          outputModalities: ['text'],
          contextWindow: 1_000_000,
        },
        contextWindow: 1_000_000,
      }),
    )
    expect(section).toMatch(/Context window: 1,000,000 tokens/)
  })

  it('preserves sub-cent rate precision (does not round to two decimals)', () => {
    const section = renderActiveModelSection(
      binding({
        modelInfo: {
          inputModalities: ['text'],
          outputModalities: ['text'],
          inputUsdPer1m: 0.075,
          outputUsdPer1m: 15,
        },
      }),
    )
    expect(section).toMatch(/\$0\.075 per 1M input tokens, \$15\.00 per 1M output tokens/)
  })
})
