import { defineConfig } from 'vitest/config'
import path from 'node:path'
import viteReact from '@vitejs/plugin-react'

// Standalone vitest config: we avoid TanStack Start's SSR pipeline and
// vite-plugin-node-polyfills here because the tests exercise pure
// browser-standard APIs (WebCrypto, React + jsdom) that don't need
// Node-stdlib shims. Keeping the test runner minimal also sidesteps
// the Rolldown/oxc deprecation warnings that the dev/build pipeline
// still emits.
export default defineConfig({
  plugins: [viteReact()],
  // Mirror the tsconfig path aliases so test files importing
  // `@/components/ui/...` resolve the same way they do in the Vite build.
  resolve: {
    alias: {
      '@': path.resolve(import.meta.dirname, 'src'),
      '#': path.resolve(import.meta.dirname, 'src'),
    },
  },
  test: {
    environment: 'jsdom',
    include: ['src/**/*.test.{ts,tsx}'],
    setupFiles: ['src/test/setup-env.ts'],
  },
})
