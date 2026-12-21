// @vitest-environment node
import { describe, expect, it } from 'vitest'

import { pinShell } from '../../scripts/pin-shell.ts'

// As the prerender writes it: one match per route level, a NUL in each id.
const NUL = String.fromCharCode(0)
const shell = (a: number, b: number, c: number) =>
  `<script>matches:$R[14]=[$R[15]={i:"__root__${NUL}",u:${a},s:"success",ssr:!0},` +
  `$R[16]={i:"${NUL}chat${NUL}chat",u:${b},s:"success",ssr:!0},` +
  `$R[17]={i:"${NUL}chat${NUL}new",u:${c},s:"success",ssr:!0}]</script><p>u:1797880309275</p>`

describe('pinShell', () => {
  it('sets every match to the commit time in milliseconds, and nothing else', () => {
    const at = 1797880000000
    expect(pinShell(shell(1797880309275, 1797880309276, 1797880309277), 1797880000)).toBe(
      shell(at, at, at),
    )
  })

  it('refuses a shell with no match time to pin', () => {
    expect(() => pinShell('<html></html>', 1797880000)).toThrow(/no route-match time/)
  })

  // Number('') is 0, which is what git printing nothing would give.
  it.each([0, Number.NaN])('refuses %s as a commit time', (seconds) => {
    expect(() => pinShell(shell(1, 2, 3), seconds)).toThrow(/not a commit time/)
  })
})
