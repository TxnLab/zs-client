import { createRouter as createTanStackRouter } from '@tanstack/react-router'
import { routeTree } from './routeTree.gen'
import { captureArrivalSource } from './lib/arrival-source'

export function getRouter() {
  // Before the router exists, on purpose — captureArrivalSource's docblock has
  // the why, and it guards its own SSR case.
  //
  // Scoped to a document load, deliberately: no hashchange/popstate listener.
  // A tagged link is always tapped from outside the app (an X timeline opens a
  // fresh WebView), so a same-document fragment change is never a real arrival
  // — and a listener would reintroduce exactly the ordering races that calling
  // it here avoids.
  captureArrivalSource()

  const router = createTanStackRouter({
    routeTree,
    scrollRestoration: true,
    defaultPreload: 'intent',
    defaultPreloadStaleTime: 0,
  })

  return router
}

declare module '@tanstack/react-router' {
  interface Register {
    router: ReturnType<typeof getRouter>
  }
}
