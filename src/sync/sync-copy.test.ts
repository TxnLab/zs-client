import { describe, expect, it } from 'vitest'

import { connectionStringFailureCopy } from './sync-copy'

describe('sync-copy — why a connection string was refused', () => {
  it('sends each failure somewhere different, because the fixes are different', () => {
    // Four reasons, four user actions. Collapsing any of them into the default
    // leaves someone repeating the one thing that cannot help: re-copying a
    // string that is structurally incomplete, or hunting for a longer copy of
    // one made by a build this device does not understand.
    expect(connectionStringFailureCopy('not-a-connection-string')).toContain('Settings')
    expect(connectionStringFailureCopy('newer-version')).toContain('Update')
    expect(connectionStringFailureCopy('malformed')).toContain('whole thing')
    expect(connectionStringFailureCopy('incomplete')).toContain('fresh one')
  })

  it('gives no two failures the same sentence', () => {
    // The `incomplete` arm in particular falls through to the default without
    // a compile error, and its default reading — "that is not a connection
    // string" — is actively wrong about a string that decoded fine.
    const said = (
      ['not-a-connection-string', 'newer-version', 'malformed', 'incomplete'] as const
    ).map(connectionStringFailureCopy)
    expect(new Set(said).size).toBe(said.length)
  })
})
