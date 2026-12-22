import { describe, expect, it } from 'vitest'
import { fetchSignedDeepDetails } from '../test/signed-details.ts'
import { effectiveCoordinates, familyKey, type ModelInfo } from './operator-details.ts'

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

describe('effectiveCoordinates', () => {
  it('declared coordinates win per field; the parser fills the gaps', () => {
    // HF-style declared: family (parent repo) + exact params, no variant/quant.
    const info: ModelInfo = {
      inputModalities: ['text'],
      outputModalities: ['text'],
      coordinates: { family: 'Qwen/Qwen2.5-7B', parameters: 7_615_616_512 },
    }
    const c = effectiveCoordinates(info, 'Qwen/Qwen2.5-7B-Instruct')
    expect(c.family).toBe('Qwen/Qwen2.5-7B') // declared wins
    expect(c.parameters).toBe(7_615_616_512) // declared exact count
    expect(c.variant).toBe('instruct') // parser fills (declared had none)
    expect(c.quantization).toBeUndefined()
  })

  it('falls back entirely to the parser when nothing is declared', () => {
    const c = effectiveCoordinates(undefined, 'meta-llama/Llama-3.1-8B-Instruct')
    expect(c.family).toBe('meta-llama/llama-3.1-8b')
    expect(c.parameters).toBe(8e9)
    expect(c.variant).toBe('instruct')
  })

  it('prefers the specific parsed variant over a coarse HF relation type', () => {
    // HF discovery sets variant to the relation ("finetune"); the id name-parses
    // to the more specific "uncensored" → the specific one wins.
    const info: ModelInfo = {
      inputModalities: [],
      outputModalities: [],
      coordinates: { family: 'google/gemma-4-26b', variant: 'finetune' },
    }
    expect(effectiveCoordinates(info, 'belt/gemma-4-26b-a4b-uncensored').variant).toBe('uncensored')
  })

  it('keeps a specific declared variant over the parsed one', () => {
    const info: ModelInfo = {
      inputModalities: [],
      outputModalities: [],
      coordinates: { variant: 'instruct' },
    }
    // declared "instruct" is not coarse → it wins even though the id parses to chat.
    expect(effectiveCoordinates(info, 'org/model-7b-chat').variant).toBe('instruct')
  })
})

describe('familyKey (case- and org-independent grouping key)', () => {
  it('clusters a declared HF family with a name-parsed one (case-insensitive)', () => {
    // The Instruct finetune declares its parent family verbatim (mixed case)…
    const declared = familyKey(
      effectiveCoordinates(
        { inputModalities: [], outputModalities: [], coordinates: { family: 'Qwen/Qwen2.5-7B' } },
        'Qwen/Qwen2.5-7B-Instruct',
      ),
    )
    // …and the base model has no declared family, so it name-parses…
    const parsed = familyKey(effectiveCoordinates(undefined, 'Qwen/Qwen2.5-7B'))
    expect(declared).toBe('qwen2.5-7b') // org stripped
    expect(parsed).toBe('qwen2.5-7b')
    expect(declared).toBe(parsed) // they group together
  })

  it('clusters the SAME base across different orgs (differ by org, share family)', () => {
    const google = familyKey(effectiveCoordinates(undefined, 'google/gemma-4-26b-a4b'))
    const belt = familyKey(effectiveCoordinates(undefined, 'belt/gemma-4-26b-a4b-uncensored'))
    expect(google).toBe('gemma-4-26b')
    expect(belt).toBe('gemma-4-26b')
    expect(google).toBe(belt)
  })

  it('is empty when no family is known', () => {
    expect(familyKey({})).toBe('')
  })
})

describe('details coordinates (via fetchModelDeepDetails)', () => {
  it('parses a coordinates block into ModelInfo', async () => {
    const fetchMock = (async () =>
      jsonResponse({
        models: [
          {
            id: 'm1',
            input_modalities: ['text'],
            output_modalities: ['text'],
            coordinates: {
              family: 'google/gemma-4-26b',
              parameters: 26_000_000_000,
              active_parameters: 4_000_000_000,
              quantization: 'Q4_K_M',
              variant: 'uncensored',
            },
          },
        ],
      })) as unknown as typeof fetch

    const info = await fetchSignedDeepDetails('http://node', 'm1', ['coordinates'], fetchMock)
    expect(info?.coordinates).toEqual({
      family: 'google/gemma-4-26b',
      parameters: 26_000_000_000,
      activeParameters: 4_000_000_000,
      quantization: 'Q4_K_M',
      variant: 'uncensored',
    })
  })

  it('ignores a malformed coordinates block (no usable field → undefined)', async () => {
    const fetchMock = (async () =>
      jsonResponse({
        models: [
          { id: 'm1', input_modalities: ['text'], coordinates: { parameters: -5, family: '' } },
        ],
      })) as unknown as typeof fetch
    const info = await fetchSignedDeepDetails('http://node', 'm1', ['coordinates'], fetchMock)
    expect(info?.coordinates).toBeUndefined()
  })
})
