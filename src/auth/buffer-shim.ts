// Assigns the browserified Buffer polyfill to globalThis.Buffer. Must load
// AFTER polyfill-shim.ts (which shims global + process) because the
// buffer module itself references those globals during its load. Keep in
// a separate file so the ES module import graph guarantees the order:
//   entry → polyfill-shim (shim globals) → buffer-shim (import + shim Buffer)
//
// Import path is the shim entry exposed by vite-plugin-node-polyfills rather
// than bare 'buffer' — that specifier would require @types/node for the
// TypeScript declaration, which we don't otherwise need.
// @ts-expect-error — shim path has no bundled .d.ts
import { Buffer } from 'vite-plugin-node-polyfills/shims/buffer'
;(globalThis as unknown as { Buffer?: unknown }).Buffer ??= Buffer
export {}
