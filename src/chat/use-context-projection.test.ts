import { renderHook } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import type { ModelInfo } from '../stream/operator-details'
import { useContextProjection } from './use-context-projection'

function model(overrides: Partial<ModelInfo> = {}): ModelInfo {
  return { inputModalities: [], outputModalities: ['text'], ...overrides }
}

function unsupported(modelInfo: ModelInfo | null): boolean {
  const { result } = renderHook(() =>
    useContextProjection({ messages: [], trimmedDraft: '', modelInfo }),
  )
  return result.current.imageModalityUnsupported
}

/**
 * The composer's image-modality warning delegates to the single capability
 * predicate `modelInfoAcceptsImageInput` rather than re-deriving the check.
 * These cases pin the permissive-on-unknown posture the inline check had,
 * plus the two things
 * the shared predicate adds.
 */
describe('useContextProjection — imageModalityUnsupported', () => {
  it('stays quiet when no model is resolved', () => {
    // Undeclared is not declared-not-supported; a false-confident warning is
    // worse than silence.
    expect(unsupported(null)).toBe(false)
  })

  it('stays quiet when the model declares no input modalities', () => {
    expect(unsupported(model({ inputModalities: [] }))).toBe(false)
  })

  it('warns on a positive declaration that excludes image', () => {
    expect(unsupported(model({ inputModalities: ['text'] }))).toBe(true)
  })

  it('stays quiet when the declaration includes image', () => {
    expect(unsupported(model({ inputModalities: ['text', 'image'] }))).toBe(false)
  })

  it('does not warn on an image-edit model, which requires an image seed', () => {
    // Regression: the old inline check had no servesImageEdit carve-out, so an
    // edit-only model warned about exactly the attachment it needs.
    expect(unsupported(model({ inputModalities: ['text'], servesImageEdit: true }))).toBe(false)
    expect(unsupported(model({ inputModalities: ['text'], imageEditRateMicroUsdc: 5 }))).toBe(false)
  })

  it('compares modality names case-insensitively', () => {
    // The old inline check used exact-case `includes('image')`.
    expect(unsupported(model({ inputModalities: ['Text', 'Image'] }))).toBe(false)
  })
})
