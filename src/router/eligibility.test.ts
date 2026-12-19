import { describe, expect, it } from 'vitest'
import { candidateRoutesFor, embeddingCandidateRoutes, TEXT_ROUTES } from './eligibility'
import { ROUTES } from './config/routes'

describe('candidateRoutesFor', () => {
  it('excludes image-generation-edit when no image is in conversation state', () => {
    const eligible = candidateRoutesFor({})
    expect(eligible.has('image-generation-edit')).toBe(false)
    for (const r of ROUTES) {
      if (r !== 'image-generation-edit') expect(eligible.has(r)).toBe(true)
    }
  })

  it('includes image-generation-edit when hasAttachedImage is true', () => {
    const eligible = candidateRoutesFor({ hasAttachedImage: true })
    expect(eligible.has('image-generation-edit')).toBe(true)
  })

  it('includes image-generation-edit when hasRecentGeneratedImage is true', () => {
    const eligible = candidateRoutesFor({ hasRecentGeneratedImage: true })
    expect(eligible.has('image-generation-edit')).toBe(true)
  })

  it('includes image-generation-edit when both flags are true', () => {
    const eligible = candidateRoutesFor({
      hasAttachedImage: true,
      hasRecentGeneratedImage: true,
    })
    expect(eligible.has('image-generation-edit')).toBe(true)
  })

  it('returns the full route set minus image-generation-edit only', () => {
    const eligible = candidateRoutesFor({})
    expect(eligible.size).toBe(ROUTES.length - 1)
  })
})

describe('embeddingCandidateRoutes (speech-act-first step 2)', () => {
  it('returns exactly the text cluster — no image routes — for empty state', () => {
    const routes = embeddingCandidateRoutes({})
    expect([...routes].sort()).toEqual([...TEXT_ROUTES].sort())
    expect(routes.has('image-generation-new')).toBe(false)
    expect(routes.has('image-generation-edit')).toBe(false)
  })

  it('bars image routes even when an image is attached (edit is structurally eligible)', () => {
    const routes = embeddingCandidateRoutes({ hasAttachedImage: true })
    expect(routes.has('image-generation-edit')).toBe(false)
    expect(routes.has('image-generation-new')).toBe(false)
    expect(routes.has('text-general')).toBe(true)
  })

  it('bars image routes when a recent generated image exists', () => {
    const routes = embeddingCandidateRoutes({ hasRecentGeneratedImage: true })
    expect(routes.has('image-generation-new')).toBe(false)
    expect(routes.has('image-generation-edit')).toBe(false)
  })

  it('TEXT_ROUTES contains no image route', () => {
    for (const r of TEXT_ROUTES) {
      expect(r.startsWith('image-')).toBe(false)
    }
  })
})
