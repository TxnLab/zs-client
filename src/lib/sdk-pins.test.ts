// @vitest-environment node
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// The SDK depends on zs-proto at one exact version, and this app imports
// zs-proto directly too. Bump one pin without the other and pnpm quietly
// installs a second copy: the app's instanceof checks on zs-proto errors then
// stop matching what the SDK throws.
const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

describe('SDK pins', () => {
  it('pins @txnlab/zs-proto at the version @txnlab/zerosignal depends on', () => {
    const app = JSON.parse(readFileSync(path.join(APP_DIR, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>
    }
    const sdk = createRequire(path.join(APP_DIR, 'package.json'))(
      '@txnlab/zerosignal/package.json',
    ) as {
      dependencies: Record<string, string>
    }
    expect(app.dependencies['@txnlab/zs-proto']).toBe(sdk.dependencies['@txnlab/zs-proto'])
  })
})
