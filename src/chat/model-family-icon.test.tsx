import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render } from '@testing-library/react'

afterEach(() => {
  cleanup()
})

import { AutoTile, familyForModelId, ModelFamilyTile } from './model-family-icon'

describe('familyForModelId', () => {
  it.each([
    ['claude-sonnet-4-6', 'anthropic'],
    ['gpt-5.2', 'openai'],
    ['o3-mini', 'openai'],
    ['gemma-4-26b-a4b-uncensored', 'google'],
    ['gemini-3-flash', 'google'],
    ['deepseek-r1-0528', 'deepseek'],
    ['glm-4.7-flash', 'zai'],
    ['zimage', 'zimage'],
    ['belt/z-image-turbo-20-NSFW-adult', 'zimage'],
    ['qwen3-coder-480b', 'qwen'],
    ['flux-edit', 'flux'],
    ['llama-4-maverick', 'meta'],
    ['x-ai/grok-4.3', 'xai'],
    ['grok-3-mini', 'xai'],
    ['mistralai/Mistral-Nemo-Instruct-2407', 'mistral'],
    ['mistralai/Mistral-Small-3.2-24B-Instruct', 'mistral'],
    ['mistralai/Mixtral-8x7B-Instruct-v0.1', 'mistral'],
    ['moonshotai/kimi-k3', 'moonshot'],
    ['kimi-k2-instruct', 'moonshot'],
    ['MiniMaxAI/Minimax-M3', 'minimax'],
    ['XiaomiMiMo/MiMo-V2.5', 'xiaomi'],
    ['XiaomiMiMo/MiMo-V2.5-Pro', 'xiaomi'],
    ['stepfun-ai/Step-3.7-Flash', 'stepfun'],
    ['tencent/Hy3', 'tencent'],
    ['poolside/Laguna-S-2.1-NVFP4', 'poolside'],
    ['mercury-2.5', 'inception'],
    ['inception/mercury-coder', 'inception'],
    ['ember-1', 'fireworks'],
    ['accounts/fireworks/models/ember-1', 'fireworks'],
    ['muse-ember', 'meta'],
    ['muse-spark-1.3-contributor', 'meta'],
    ['muse-spark-open', 'meta'],
    ['ergo-1.0', 'amazon'],
    ['amazon/ergo-1.0', 'amazon'],
    ['Inkling-2-Mini', 'thinkingmachines'],
    ['Inkling-2-Small', 'thinkingmachines'],
    ['beam-1.0-501b-a23b', 'reflection'],
  ] as const)('%s → %s', (id, family) => {
    expect(familyForModelId(id)).toBe(family)
  })

  it('matches case-insensitively over namespaced raw ids', () => {
    expect(familyForModelId('belt/Qwen3-Coder-480B')).toBe('qwen')
    expect(familyForModelId('belt/gemma-4-26b-a4b-uncensored')).toBe('google')
  })

  it('applies rules in priority order — first match wins', () => {
    // "deepseek…qwen" matches both; gemma/gemini outranks deepseek's
    // position only when it appears — deepseek rule precedes qwen.
    expect(familyForModelId('deepseek-r1-distill-qwen-32b')).toBe('deepseek')
    // claude outranks everything.
    expect(familyForModelId('claude-gpt-hybrid')).toBe('anthropic')
    // muse-ember is Meta's, though it also carries Fireworks' \bember\b.
    expect(familyForModelId('muse-ember')).toBe('meta')
  })

  it('requires a word boundary for muse, ergo, inkling and beam', () => {
    expect(familyForModelId('amuse-7b')).toBe('unknown')
    expect(familyForModelId('museum-1')).toBe('unknown')
    expect(familyForModelId('cergo-1')).toBe('unknown')
    expect(familyForModelId('inklings-1')).toBe('unknown')
    expect(familyForModelId('sunbeam-2')).toBe('unknown')
    // Bare "reflection" is a community fine-tune suffix, not Reflection AI.
    expect(familyForModelId('reflection-70b')).toBe('unknown')
  })

  it('requires a word boundary for gpt, glm and ember', () => {
    // Embedded "gpt"/"glm" with no word boundary before them must not
    // match openai/zai — these fall through to unknown.
    expect(familyForModelId('minigpt-9')).toBe('unknown')
    expect(familyForModelId('paraglm-1')).toBe('unknown')
    // Same for ember — "member"/"remember" must not read as Fireworks.
    expect(familyForModelId('member-1')).toBe('unknown')
    expect(familyForModelId('remember-7b')).toBe('unknown')
  })

  it('returns unknown when nothing matches', () => {
    expect(familyForModelId('mystery-model-9000')).toBe('unknown')
  })
})

describe('ModelFamilyTile', () => {
  it('renders the matched family glyph with data-family', () => {
    const { getByTestId } = render(<ModelFamilyTile modelId="claude-sonnet-4-6" size="row" />)
    const tile = getByTestId('model-family-tile')
    expect(tile.dataset.family).toBe('anthropic')
    expect(tile.getAttribute('aria-hidden')).toBe('true')
    expect(tile.querySelector('svg')).not.toBeNull()
  })

  it('renders the designed dashed fallback for unknown families', () => {
    const { getByTestId } = render(<ModelFamilyTile modelId="mystery-model-9000" size="row" />)
    const tile = getByTestId('model-family-tile')
    expect(tile.dataset.family).toBe('unknown')
    expect(tile.querySelector('rect[stroke-dasharray]')).not.toBeNull()
  })
})

describe('AutoTile', () => {
  it('renders the zap tile', () => {
    const { getByTestId } = render(<AutoTile size="pill" />)
    const tile = getByTestId('model-family-tile-auto')
    expect(tile.getAttribute('aria-hidden')).toBe('true')
    expect(tile.querySelector('svg')).not.toBeNull()
  })
})
