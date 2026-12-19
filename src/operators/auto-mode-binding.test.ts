import { describe, expect, it } from 'vitest'

import {
  bindingProducesImage,
  bindingProducesImageEdit,
  bindingProducesImageGen,
  isTextRoute,
  rowMatchesRouteFamily,
} from './auto-mode-binding.ts'
import type { UniqueModelRow } from './catalog.ts'
import type { ModelInfo } from '../stream/operator-details.ts'

describe('bindingProducesImage', () => {
  it('returns true when outputModalities contains "image" (case-insensitive)', () => {
    expect(bindingProducesImage(['image'])).toBe(true)
    expect(bindingProducesImage(['IMAGE'])).toBe(true)
    expect(bindingProducesImage(['Image'])).toBe(true)
    expect(bindingProducesImage(['text', 'image'])).toBe(true)
  })

  it('returns false when outputModalities is missing image', () => {
    expect(bindingProducesImage(['text'])).toBe(false)
    expect(bindingProducesImage([])).toBe(false)
  })

  it('returns false on undefined or null', () => {
    expect(bindingProducesImage(undefined)).toBe(false)
    expect(bindingProducesImage(null)).toBe(false)
  })
})

describe('bindingProducesImageEdit', () => {
  it('returns true when output is image and the edit factor is positive', () => {
    expect(bindingProducesImageEdit(['image'], 200_000)).toBe(true)
    expect(bindingProducesImageEdit(['text', 'image'], 1)).toBe(true)
  })

  it('returns false when outputModalities lacks image, even with a positive factor', () => {
    // The factor without an image-output declaration is meaningless; the
    // node rejects edit requests against text-only models.
    expect(bindingProducesImageEdit(['text'], 200_000)).toBe(false)
    expect(bindingProducesImageEdit([], 200_000)).toBe(false)
  })

  it('returns false when the edit factor is missing, zero, or negative', () => {
    // Mirrors the gen-side rule: an image-output model that hasn't priced
    // the edit surface should not be dispatched against /v1/images/edits
    // (the reserve sizing would be wrong).
    expect(bindingProducesImageEdit(['image'], null)).toBe(false)
    expect(bindingProducesImageEdit(['image'], undefined)).toBe(false)
    expect(bindingProducesImageEdit(['image'], 0)).toBe(false)
    expect(bindingProducesImageEdit(['image'], -1)).toBe(false)
  })

  it('returns false when both signals are missing', () => {
    expect(bindingProducesImageEdit(undefined, undefined)).toBe(false)
    expect(bindingProducesImageEdit(null, null)).toBe(false)
  })
})

describe('bindingProducesImageGen', () => {
  it('returns true when output is image and the gen factor is positive', () => {
    expect(bindingProducesImageGen(['image'], 200_000)).toBe(true)
    expect(bindingProducesImageGen(['text', 'image'], 1)).toBe(true)
  })

  it('returns true when output is image and the serves-gen flag is set (free 0-rate route)', () => {
    expect(bindingProducesImageGen(['image'], null, true)).toBe(true)
    expect(bindingProducesImageGen(['image'], 0, true)).toBe(true)
  })

  it('returns false when outputModalities lacks image, even with a positive factor', () => {
    expect(bindingProducesImageGen(['text'], 200_000)).toBe(false)
    expect(bindingProducesImageGen([], 200_000, true)).toBe(false)
  })

  it('returns false for an edit-only image model (image output, no gen signal)', () => {
    // The flux-edit shape: emits image output via /v1/images/edits but declares
    // no generation capability. It must NOT qualify for the new-image family.
    expect(bindingProducesImageGen(['image'], null)).toBe(false)
    expect(bindingProducesImageGen(['image'], undefined)).toBe(false)
    expect(bindingProducesImageGen(['image'], 0)).toBe(false)
    expect(bindingProducesImageGen(['image'], -1)).toBe(false)
    expect(bindingProducesImageGen(['image'], null, false)).toBe(false)
  })

  it('returns false when both signals are missing', () => {
    expect(bindingProducesImageGen(undefined, undefined)).toBe(false)
    expect(bindingProducesImageGen(null, null)).toBe(false)
  })
})

// rowMatchesRouteFamily reads only `defaultModelInfo`, so a partial row with just
// that field is sufficient to exercise the family predicate in isolation.
function rowWith(info: Partial<ModelInfo> | null): UniqueModelRow {
  return { defaultModelInfo: info } as unknown as UniqueModelRow
}
const textInfo: Partial<ModelInfo> = { inputModalities: ['text'], outputModalities: ['text'] }
const imageInfo: Partial<ModelInfo> = { inputModalities: ['text'], outputModalities: ['image'] }

describe('isTextRoute', () => {
  it('is true for the text routes', () => {
    expect(isTextRoute('text-general')).toBe(true)
    expect(isTextRoute('text-code')).toBe(true)
    expect(isTextRoute('text-reasoning')).toBe(true)
  })

  it('is false for the image routes', () => {
    expect(isTextRoute('image-generation-new')).toBe(false)
    expect(isTextRoute('image-generation-edit')).toBe(false)
  })
})

describe('rowMatchesRouteFamily', () => {
  it('text routes match non-image rows and exclude image rows', () => {
    expect(rowMatchesRouteFamily(rowWith(textInfo), 'text-general')).toBe(true)
    expect(rowMatchesRouteFamily(rowWith(imageInfo), 'text-general')).toBe(false)
    // A missing modelInfo is treated as non-image → still a text-family member.
    expect(rowMatchesRouteFamily(rowWith(null), 'text-general')).toBe(true)
  })

  it('image-generation-new requires image output AND a gen signal', () => {
    // image output but no gen rate / flag → not in the new-image family (an
    // edit-only model like flux-edit produces image output but cannot generate).
    expect(rowMatchesRouteFamily(rowWith(imageInfo), 'image-generation-new')).toBe(false)
    expect(
      rowMatchesRouteFamily(
        rowWith({ ...imageInfo, servesImageGen: true }),
        'image-generation-new',
      ),
    ).toBe(true)
    expect(
      rowMatchesRouteFamily(
        rowWith({ ...imageInfo, imageRateMicroUsdc: 200_000 }),
        'image-generation-new',
      ),
    ).toBe(true)
    // a text row can never be in the new-image family even with a gen flag set
    expect(
      rowMatchesRouteFamily(rowWith({ ...textInfo, servesImageGen: true }), 'image-generation-new'),
    ).toBe(false)
  })

  it('excludes an edit-only model from new-image while keeping it in the edit family', () => {
    // Regression for the flux-edit misroute: a model that serves edits but not
    // generation must match image-generation-edit and NOT image-generation-new,
    // so the resolver never commits the new route to a model whose dispatch
    // (servesImageGen) would then fail closed with "cannot generate images".
    const editOnly: Partial<ModelInfo> = {
      ...imageInfo,
      servesImageEdit: true,
      imageEditRateMicroUsdc: 200_000,
      servesImageGen: false,
      imageRateMicroUsdc: 0,
    }
    expect(rowMatchesRouteFamily(rowWith(editOnly), 'image-generation-edit')).toBe(true)
    expect(rowMatchesRouteFamily(rowWith(editOnly), 'image-generation-new')).toBe(false)
  })

  it('image-generation-edit requires image output AND an edit signal', () => {
    // image output but no edit rate / flag → not in the edit family
    expect(rowMatchesRouteFamily(rowWith(imageInfo), 'image-generation-edit')).toBe(false)
    expect(
      rowMatchesRouteFamily(
        rowWith({ ...imageInfo, servesImageEdit: true }),
        'image-generation-edit',
      ),
    ).toBe(true)
    expect(
      rowMatchesRouteFamily(
        rowWith({ ...imageInfo, imageEditRateMicroUsdc: 200_000 }),
        'image-generation-edit',
      ),
    ).toBe(true)
    // a text row can never be in the edit family even with an edit flag set
    expect(
      rowMatchesRouteFamily(
        rowWith({ ...textInfo, servesImageEdit: true }),
        'image-generation-edit',
      ),
    ).toBe(false)
  })
})
