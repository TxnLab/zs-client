import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import {
  Outlet,
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from '@tanstack/react-router'

import { MarketingLink, SiteLink } from './marketing-link'
import { clickLeavesDocument } from '@/test/click-leaves-document'

afterEach(cleanup)

async function inRouter(ui: React.ReactNode) {
  const rootRoute = createRootRoute({ component: () => <Outlet /> })
  const page = createRoute({ getParentRoute: () => rootRoute, path: '/', component: () => ui })
  const sync = createRoute({ getParentRoute: () => rootRoute, path: '/sync' })
  const router = createRouter({
    routeTree: rootRoute.addChildren([page, sync]),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  })
  await router.load()
  render(<RouterProvider router={router} />)
}

describe('<MarketingLink>', () => {
  it('keeps the hash on a marketing page', () => {
    render(
      <MarketingLink to="/pricing" hash="models">
        Models
      </MarketingLink>,
    )
    expect(screen.getByText('Models').getAttribute('href')).toBe(
      'https://zerosignal.ai/pricing#models',
    )
  })

  it('is a plain anchor, leaving the SPA on click', () => {
    render(<MarketingLink to="/">Home</MarketingLink>)
    const link = screen.getByText('Home')
    expect(link.getAttribute('href')).toBe('/')
    expect(clickLeavesDocument(link)).toBe(true)
  })
})

describe('<SiteLink>', () => {
  it('leaves the SPA for a marketing-owned path', async () => {
    await inRouter(<SiteLink to="/faq">FAQ</SiteLink>)
    const link = await screen.findByText('FAQ')
    expect(link.getAttribute('href')).toBe('https://zerosignal.ai/faq')
    expect(clickLeavesDocument(link)).toBe(true)
  })

  it('stays in the SPA for an app route', async () => {
    await inRouter(<SiteLink to="/sync">Sync</SiteLink>)
    const link = await screen.findByText('Sync')
    expect(link.getAttribute('href')).toBe('/sync')
    expect(clickLeavesDocument(link)).toBe(false)
  })
})
