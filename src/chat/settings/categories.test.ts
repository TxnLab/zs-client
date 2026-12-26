import { afterEach, describe, expect, it, vi } from 'vitest'

async function load(flag: string) {
  vi.resetModules()
  vi.stubEnv('VITE_ZS_CONNECTORS', flag)
  return import('./categories')
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.resetModules()
})

describe('the Connectors category', () => {
  it('sits right after Tools in a build with connectors', async () => {
    const { CATEGORIES, findCategory } = await load('1')
    const ids = CATEGORIES.map((c) => c.id)
    expect(ids.indexOf('connectors')).toBe(ids.indexOf('tools') + 1)
    expect(findCategory('connectors')).toMatchObject({
      label: 'Connectors',
      description: 'Linear, Notion and Google Drive',
    })
  })

  it('does not exist in a build without connectors', async () => {
    const { CATEGORIES } = await load('')
    expect(CATEGORIES.map((c) => c.id)).not.toContain('connectors')
  })
})

describe('the App accounts category', () => {
  async function loadConnect(flag: string) {
    vi.resetModules()
    vi.stubEnv('VITE_ZS_CONNECT', flag)
    return import('./categories')
  }

  it('sits right after Account in a build with Connect', async () => {
    const { CATEGORIES, findCategory } = await loadConnect('1')
    const ids = CATEGORIES.map((c) => c.id)
    expect(ids.indexOf('apps')).toBe(ids.indexOf('account') + 1)
    expect(findCategory('apps')).toMatchObject({
      label: 'App accounts',
      description: 'Apps and agents you have set money aside for',
    })
  })

  it('is shown whenever it exists', async () => {
    const { findCategory } = await loadConnect('1')
    expect(findCategory('apps')?.visible()).toBe(true)
  })

  it('does not exist in a build without Connect', async () => {
    const { CATEGORIES } = await loadConnect('')
    expect(CATEGORIES.map((c) => c.id)).not.toContain('apps')
  })
})
