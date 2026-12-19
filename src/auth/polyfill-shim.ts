// Must be the FIRST import in any entry that pulls in xhd-wallet-api's
// Node-crypto polyfill chain. `randomfill`, `safe-buffer`, and friends read
// `global.*` and `process.*` directly at module load, and
// vite-plugin-node-polyfills' `globals` option does not inject these shims
// into worker bundles in Vite 8. ES module imports are hoisted, so importing
// this file before anything else guarantees the shims run first.

type MutableGlobal = Record<string, unknown>
const g = globalThis as unknown as MutableGlobal

g.global ??= globalThis
g.process ??= {
  env: {},
  browser: true,
  version: '',
  versions: {},
  nextTick: (fn: (...args: unknown[]) => unknown, ...args: unknown[]) =>
    queueMicrotask(() => fn(...args)),
}

export {}
