// @vitest-environment node
// The build check (scripts/check-connect-dce.mjs) is what stands between a
// flag-off build and a bundle that carries the card-key salts; a check that
// can't fail guards nothing. Runs the script against fake build outputs.

import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const SCRIPT = resolve(__dirname, '../../scripts/check-connect-dce.mjs')
const dirs: string[] = []

function run(files: Record<string, string>, flag: '1' | '' = '', outDir: string | null = 'dist') {
  const dir = mkdtempSync(join(tmpdir(), 'connect-dce-'))
  dirs.push(dir)
  if (outDir) {
    for (const [name, text] of Object.entries(files)) {
      const path = join(dir, outDir, name)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, text)
    }
  }
  return spawnSync(process.execPath, [SCRIPT], {
    cwd: dir,
    env: { ...process.env, VITE_ZS_CONNECT: flag },
    encoding: 'utf8',
  })
}

const bundle = (text: string) => ({ 'index.js': `const x = 1; ${text}` })

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('check-connect-dce', () => {
  it('passes a clean output', () => {
    const r = run(bundle('const dek = "dek.connectors"'))
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('OK')
  })

  it.each([
    'zerosignal/connect-grant/v1',
    'zerosignal/connect-grant-lease/v1',
    'zerosignal/connect/v1',
    'zerosignal/connect-tombstone/v1',
    'zs-connect:',
    'connect:note:',
    'connect:app:',
    'this origin may not connect',
    'not the tombstone call for this key',
    'could not tell whether the group landed',
    'zs-connect-revoke-floor',
    'the revoke confirmed, but the chain does not show it',
    'Could not get a price for converting USDC to ALGO',
    'nothing was set aside for the app',
    'Before you move, switch off',
    'Recording this costs',
    'is now under your key',
    'Waiting for a request the app started',
    'Getting your money back',
    'can no longer connect to ZeroSignal',
    'before topping up an app',
    'setup deposit is short of what it needs',
    'Its key no longer works. Switch it off',
    'Pick at least one operator',
    'App accounts',
    'Apps and agents you have set money aside for',
    'zerosignal/agent-grant/v1',
    'connect:name:',
    'ZS_GRANT_TOKEN',
    'None of its secrets work',
  ])('fails on the marker %s, naming it and the file', (marker) => {
    const r = run(bundle(`f("${marker}")`))
    expect(r.status).toBe(1)
    expect(r.stderr).toContain(`"${marker}"`)
    expect(r.stderr).toContain('index.js')
  })

  it.each(['"dek.connect"', "'dek.connect.note'", '`dek.connect`'])(
    'fails on the quoted string %s',
    (quoted) => {
      const r = run(bundle(`h(${quoted})`))
      expect(r.status).toBe(1)
      expect(r.stderr).toContain('dek')
    },
  )

  it.each(['"dek.connect"', "'dek.connect'", '`dek.connect`'])(
    'names the dek.connect pattern for %s',
    (quoted) => {
      const r = run(bundle(`h(${quoted})`))
      expect(r.status).toBe(1)
      expect(r.stderr).toContain(String.raw`dek\.connect[`)
    },
  )

  it.each(['"dek.connect.note"', "'dek.connect.note'", '`dek.connect.note`'])(
    'names the dek.connect.note pattern for %s',
    (quoted) => {
      const r = run(bundle(`h(${quoted})`))
      expect(r.status).toBe(1)
      expect(r.stderr).toContain(String.raw`dek\.connect\.note`)
    },
  )

  it('passes dek.connectors and an unquoted dek.connect inside a longer token', () => {
    expect(run(bundle('a("dek.connectors"); b("x.dek.connect.y"); c(dek.connect)')).status).toBe(0)
  })

  it('finds a marker in a worker chunk', () => {
    const r = run({
      'index.js': 'ok()',
      'assets/session.worker-Ab12Cd.js': 'x("zerosignal/connect/v1")',
    })
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('session.worker-Ab12Cd.js')
  })

  it('ignores source maps', () => {
    const r = run({ 'index.js': 'ok()', 'index.js.map': '"zerosignal/connect/v1"' })
    expect(r.status).toBe(0)
  })

  it('does not apply to a build made with VITE_ZS_CONNECT=1, and scans nothing', () => {
    const r = run(bundle('f("zerosignal/connect/v1")'), '1', null)
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('does not apply')
  })

  it('fails when the output directory holds no JS file', () => {
    const r = run({ 'index.html': '<p>hi</p>', 'data.json': '{}' })
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('no JS files found under dist')
  })

  it.each(['.output', 'dist'])(
    'finds a leak under %s when it is the only output directory',
    (dir) => {
      const r = run(bundle('f("zerosignal/connect/v1")'), '', dir)
      expect(r.status).toBe(1)
      expect(r.stderr).toContain('leaked into a build')
      expect(r.stderr).toContain(`${dir}/index.js`)
    },
  )

  it('fails when there is no output directory', () => {
    const r = run({}, '', null)
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('no build output')
  })
})
