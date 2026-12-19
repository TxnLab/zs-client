/* @vitest-environment jsdom */
import { afterEach, describe, expect, it } from 'vitest'
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from '@tanstack/react-router'

import { Route as IndexRoute } from './index'
import { Route as ChatRoute } from './chat'
import { setSessionRouteGate } from '../auth/route-gate'

type BeforeLoad = () => void
const indexBeforeLoad = (IndexRoute.options as { beforeLoad: BeforeLoad }).beforeLoad
const chatBeforeLoad = (ChatRoute.options as { beforeLoad: BeforeLoad }).beforeLoad

// The real `/` and `/chat` guards in one tree, so the pair is exercised
// together: `/` forwards to /chat, and /chat must never send anyone back to
// `/` — on an origin outside the marketing proxy that would be a reload loop.
//
// A loop never settles and starves the test timeout, so the guards are
// counted and the walk aborts after a few hops: a regression fails, not hangs.
async function landingFor(path: string) {
  let hops = 0
  const counted = (guard: BeforeLoad) => () => {
    if (++hops > 5) throw new Error('redirect loop between / and /chat')
    guard()
  }
  const rootRoute = createRootRoute()
  const routes = [
    createRoute({
      getParentRoute: () => rootRoute,
      path: '/',
      beforeLoad: counted(indexBeforeLoad),
    }),
    createRoute({
      getParentRoute: () => rootRoute,
      path: '/chat',
      beforeLoad: counted(chatBeforeLoad),
    }),
    createRoute({ getParentRoute: () => rootRoute, path: '/login' }),
  ]
  const router = createRouter({
    routeTree: rootRoute.addChildren(routes),
    history: createMemoryHistory({ initialEntries: [path] }),
  })
  await router.load()
  return router.state.location.pathname
}

describe('/ app route', () => {
  afterEach(() => {
    setSessionRouteGate({ ready: false, hasPublicKey: false, hasWarmRecord: false })
  })

  it('forwards a signed-in visitor to /chat', async () => {
    setSessionRouteGate({ ready: true, hasPublicKey: true, hasWarmRecord: true })
    expect(await landingFor('/')).toBe('/chat')
  })

  it('forwards a warm-but-locked visitor to /chat (the lock panel handles it)', async () => {
    setSessionRouteGate({ ready: true, hasPublicKey: false, hasWarmRecord: true })
    expect(await landingFor('/')).toBe('/chat')
  })

  it('lands a visitor with no session on /login, not back on /', async () => {
    setSessionRouteGate({ ready: true, hasPublicKey: false, hasWarmRecord: false })
    expect(await landingFor('/')).toBe('/login')
  })
})
