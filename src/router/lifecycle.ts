// Lifecycle helpers for the auto-mode router worker.
//
// Both helpers dynamically import `./router.ts` so the router module
// (and the worker chunk transitively) stays out of the main entry's
// static dependency graph — a user who never opts into auto mode never
// downloads the router module or instantiates the worker. The dynamic
// imports go through the same chunk Vite produces for the existing
// listener-seam call site in `src/state/conversation/listeners.ts`.

/** Pre-warm the embedding worker in the background. Fire-and-forget:
 *  errors surface via the router's `router:worker-init-failed` journal
 *  event and the proxy then degrades to manual-mode dispatch — no
 *  exception escapes here.
 *
 *  Triggers:
 *    - Warm-record hydration when `SessionRecord.autoMode === true`
 *      (main-thread preload here once saturated PRF unlock; worker
 *      isolation makes it safe).
 *    - Auto-row select in the picker — picks up the cold load while
 *      the user is closing the picker and reaching for the composer. */
export function ensureRouterWarm(): void {
  void (async () => {
    try {
      const mod = await import('./router.ts')
      await mod.getCompositeRouter().ensureWarm()
    } catch {
      // The proxy emits the journal event internally on init failure.
      // Swallow here so a pre-warm trigger never propagates an error
      // to React state.
    }
  })()
}

/** Terminate the singleton router's worker if one has been
 *  instantiated. Hooked into the session-clear primitive: the worker holds no
 *  secrets, but it holds ~25 MB of model + ONNX runtime state, so a
 *  clean lifecycle boundary at session end keeps memory and the
 *  /debug workers panel honest. */
export function terminateRouterWorker(): void {
  void (async () => {
    try {
      const mod = await import('./router.ts')
      mod.terminateCompositeRouter()
    } catch {
      // If the router module hasn't been imported yet, there's nothing
      // to terminate. The dynamic import may also fail (e.g. network
      // gone post-logout); either way, there's no recovery path.
    }
  })()
}
