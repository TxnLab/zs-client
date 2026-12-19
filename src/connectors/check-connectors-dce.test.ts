// @vitest-environment node
// The build check (scripts/check-connectors-dce.mjs) is what stands between a
// preview and a bundle that keeps raw vendor output; a check that can't fail
// guards nothing. Runs the script against fake build outputs.

import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const SCRIPT = resolve(__dirname, '../../scripts/check-connectors-dce.mjs')
const dirs: string[] = []

function run(bundle: string, flag: '1' | '') {
  const dir = mkdtempSync(join(tmpdir(), 'dce-'))
  dirs.push(dir)
  mkdirSync(join(dir, 'dist'))
  writeFileSync(join(dir, 'dist', 'index.js'), bundle)
  return spawnSync(process.execPath, [SCRIPT], {
    cwd: dir,
    env: { ...process.env, VITE_ZS_CONNECTORS: flag },
    encoding: 'utf8',
  })
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('check-connectors-dce', () => {
  it('a flag-on build passes with connectors in it, and no dev capture', () => {
    expect(
      run('const a = "linear__list_issues"; const b = "Send this to the model?"', '1').status,
    ).toBe(0)
  })

  it('a flag-on build fails if the dev capture button survived', () => {
    const r = run('label("Copy raw + sent (dev)")', '1')
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('dev-only fixture capture')
  })

  it('a flag-on build fails if the raw result retention survived', () => {
    expect(run('budget.devRawResult = new Map()', '1').status).toBe(1)
  })

  it("a flag-off build fails if Google's scripts or the Drive tools survived", () => {
    expect(run('s.src="https://accounts.google.com/gsi/client"', '').status).toBe(1)
    expect(run('s.src="https://apis.google.com/js/api.js"', '').status).toBe(1)
    expect(run('name("drive__read")', '').status).toBe(1)
    // A whole-env inline would carry the Google values too.
    expect(run('({VITE_ZS_GOOGLE_API_KEY:"k"})', '').status).toBe(1)
  })

  it('a flag-off build fails on any connector marker, part 2 copy included', () => {
    expect(run('x("The user declined this lookup.")', '').status).toBe(1)
    expect(run('ok()', '').status).toBe(0)
  })
})
