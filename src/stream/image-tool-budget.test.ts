import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  DEFAULT_MAX_IMAGES_PER_REQUEST,
  ZS_IMAGE_EDIT_TOOL,
  ZS_IMAGE_GENERATION_TOOL,
  MAX_IMAGES_PER_REQUEST_CAP,
  formatMaxImagesLabel,
  getMaxImagesPerRequest,
  isZsImageToolType,
  setMaxImagesPerRequest,
} from './image-tool-budget.ts'

describe('image-tool-budget setting', () => {
  beforeEach(() => localStorage.clear())
  afterEach(() => localStorage.clear())

  it('defaults to 1 (on) when unset', () => {
    expect(getMaxImagesPerRequest()).toBe(DEFAULT_MAX_IMAGES_PER_REQUEST)
    expect(DEFAULT_MAX_IMAGES_PER_REQUEST).toBe(1)
  })

  it('round-trips a set value', () => {
    setMaxImagesPerRequest(4)
    expect(getMaxImagesPerRequest()).toBe(4)
  })

  it('clamps: negatives → 0, floors floats, caps at the per-request ceiling', () => {
    setMaxImagesPerRequest(-3)
    expect(getMaxImagesPerRequest()).toBe(0)
    setMaxImagesPerRequest(2.9)
    expect(getMaxImagesPerRequest()).toBe(2)
    setMaxImagesPerRequest(MAX_IMAGES_PER_REQUEST_CAP + 100)
    expect(getMaxImagesPerRequest()).toBe(MAX_IMAGES_PER_REQUEST_CAP)
  })

  it('falls back to the default on garbage stored values', () => {
    localStorage.setItem('hayai:maxImagesPerRequest', 'not-a-number')
    expect(getMaxImagesPerRequest()).toBe(DEFAULT_MAX_IMAGES_PER_REQUEST)
  })

  it('formats the Settings label', () => {
    expect(formatMaxImagesLabel(0)).toBe('Off')
    expect(formatMaxImagesLabel(1)).toBe('1 image per request')
    expect(formatMaxImagesLabel(4)).toBe('4 images per request')
  })

  it('recognises the two image-tool wire types', () => {
    expect(isZsImageToolType(ZS_IMAGE_GENERATION_TOOL)).toBe(true)
    expect(isZsImageToolType(ZS_IMAGE_EDIT_TOOL)).toBe(true)
    expect(isZsImageToolType('zs_web_search')).toBe(false)
  })
})
