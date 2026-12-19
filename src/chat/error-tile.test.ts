import { describe, expect, it } from 'vitest'
import { splitCatalogCopy } from './error-tile'

describe('splitCatalogCopy', () => {
  it('leads with what happened and mutes what to do', () => {
    expect(
      splitCatalogCopy(
        'This conversation is too long for the current model. Start a new conversation or switch to a model with a larger context window.',
      ),
    ).toEqual({
      title: 'This conversation is too long for the current model.',
      body: 'Start a new conversation or switch to a model with a larger context window.',
    })
  })

  it('keeps one-sentence copy whole as the title', () => {
    expect(splitCatalogCopy('The operator is busy right now.')).toEqual({
      title: 'The operator is busy right now.',
      body: null,
    })
  })

  it('does not split inside a number or an identifier', () => {
    expect(splitCatalogCopy('Needs 0.5 ALGO for max_output_tokens.v2 now.')).toEqual({
      title: 'Needs 0.5 ALGO for max_output_tokens.v2 now.',
      body: null,
    })
  })
})
