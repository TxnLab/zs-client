import { describe, expect, it } from 'vitest'
import { parseModelName } from './model-name.ts'

describe('parseModelName', () => {
  it('parses an uncensored MoE finetune', () => {
    const c = parseModelName('belt/gemma-4-26b-a4b-uncensored')
    expect(c.org).toBe('belt')
    expect(c.base).toBe('gemma-4-26b')
    expect(c.family).toBe('belt/gemma-4-26b')
    expect(c.parameters).toBe(26e9)
    expect(c.activeParameters).toBe(4e9)
    expect(c.variant).toBe('uncensored')
  })

  it('parses the base MoE model to the SAME family (so siblings cluster)', () => {
    const c = parseModelName('google/gemma-4-26b-a4b')
    expect(c.family).toBe('google/gemma-4-26b')
    expect(c.parameters).toBe(26e9)
    expect(c.activeParameters).toBe(4e9)
    expect(c.variant).toBeUndefined()
  })

  it('normalizes case + keeps version dots; base and instruct share a family', () => {
    const base = parseModelName('Qwen/Qwen2.5-7B')
    const instruct = parseModelName('Qwen/Qwen2.5-7B-Instruct')
    expect(base.family).toBe('qwen/qwen2.5-7b')
    expect(instruct.family).toBe('qwen/qwen2.5-7b') // instruct stripped → same family
    expect(base.parameters).toBe(7e9)
    expect(instruct.variant).toBe('instruct')
  })

  it('handles an un-orged spelling that matches the orged one after lowercasing', () => {
    expect(parseModelName('qwen2.5-7b').family).toBe('qwen2.5-7b')
    expect(parseModelName('Qwen/Qwen2.5-7B').family).toBe('qwen/qwen2.5-7b')
    // (the two differ by org; digest-gated failover, not the parser, unifies them)
  })

  it('parses meta-llama instruct', () => {
    const c = parseModelName('meta-llama/Llama-3.1-8B-Instruct')
    expect(c.org).toBe('meta-llama')
    expect(c.base).toBe('llama-3.1-8b')
    expect(c.family).toBe('meta-llama/llama-3.1-8b')
    expect(c.parameters).toBe(8e9)
    expect(c.variant).toBe('instruct')
  })

  it('extracts a quant token and strips a .gguf extension', () => {
    const c = parseModelName('bartowski/Qwen2.5-7B-Instruct-Q4_K_M.gguf')
    expect(c.quantization).toBe('Q4_K_M')
    expect(c.variant).toBe('instruct')
    expect(c.parameters).toBe(7e9)
    expect(c.base).toBe('qwen2.5-7b') // quant + variant + .gguf stripped
    expect(c.family).toBe('bartowski/qwen2.5-7b')
  })

  it('parses an M-suffixed small model', () => {
    expect(parseModelName('org/tiny-512m').parameters).toBe(512e6)
  })

  it('parses google "it" instruct suffix and lowercases a fp8 quant', () => {
    const c = parseModelName('google/gemma-2-9b-it')
    expect(c.variant).toBe('it')
    expect(c.parameters).toBe(9e9)
    const f = parseModelName('org/llama-3-70b-fp8')
    expect(f.quantization).toBe('fp8') // fp/bf/awq/gptq lowercased; Q*/IQ* uppercased
    expect(f.parameters).toBe(70e9)
  })

  it('strips a GGUF/hf container suffix so it clusters with the clean id', () => {
    expect(parseModelName('TheBloke/Llama-2-13B-chat-GGUF').family).toBe('thebloke/llama-2-13b')
    expect(parseModelName('meta-llama/Llama-2-13b-chat-hf').family).toBe('meta-llama/llama-2-13b')
    expect(parseModelName('meta-llama/Llama-2-13b').family).toBe('meta-llama/llama-2-13b')
  })

  it('strips context-length suffixes so 4k/128k variants share a family', () => {
    expect(parseModelName('microsoft/phi-3-mini-4k-instruct').family).toBe('microsoft/phi-3-mini')
    expect(parseModelName('microsoft/phi-3-mini-128k-instruct').family).toBe('microsoft/phi-3-mini')
    expect(parseModelName('gradientai/Llama-3-8B-Instruct-262k').family).toBe(
      'gradientai/llama-3-8b',
    )
    expect(parseModelName('gradientai/Llama-3-8B-Instruct-262k').parameters).toBe(8e9)
  })

  it('picks the most-specific variant when several are present', () => {
    const c = parseModelName('org/mymodel-7b-instruct-uncensored')
    expect(c.variant).toBe('uncensored') // not "instruct"
    expect(c.base).toBe('mymodel-7b') // both variant tokens stripped
  })

  it('does not read a lone "1m" context as a parameter count', () => {
    expect(parseModelName('org/longchat-1m').parameters).toBeUndefined()
    expect(parseModelName('org/tiny-512m').parameters).toBe(512e6) // real small model kept
  })

  it('handles a "kx" MoE name and a no-size model without bogus params', () => {
    expect(parseModelName('mistralai/Mixtral-8x7B-Instruct-v0.1').parameters).toBeUndefined()
    expect(parseModelName('deepseek-ai/DeepSeek-V3').parameters).toBeUndefined()
  })

  it('does not mistake "qwen" for a quant or a size', () => {
    const c = parseModelName('Qwen/Qwen3-30B-A3B')
    expect(c.quantization).toBeUndefined()
    expect(c.parameters).toBe(30e9)
    expect(c.activeParameters).toBe(3e9)
    expect(c.family).toBe('qwen/qwen3-30b')
  })

  it('handles a bare non-HF id with no size/quant/variant', () => {
    const c = parseModelName('gpt-4o-mini')
    expect(c.family).toBe('gpt-4o-mini')
    expect(c.parameters).toBeUndefined()
    expect(c.org).toBeUndefined()
  })

  it('returns empty for empty input', () => {
    expect(parseModelName('')).toEqual({})
  })
})
