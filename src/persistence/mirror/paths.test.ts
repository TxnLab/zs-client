import { describe, expect, it } from 'vitest'

import {
  bucketFor,
  conversationPath,
  isConflictCopy,
  isIgnorableEntry,
  messagePath,
  parseRelPath,
  recordIdFromFileName,
  tombstonePath,
} from './paths'

const DEV = 'aaaa1111'
const UUID = '550e8400-e29b-41d4-a716-446655440000'

describe('mirror/paths — layout', () => {
  it('nests every record under the writing device', () => {
    // The one-writer-per-file invariant lives in this shape: a device only
    // ever writes inside its own subtree, so no provider ever sees two
    // machines writing one path.
    expect(conversationPath(DEV, 'conv-1')).toEqual([
      'zs-chats',
      'devices',
      DEV,
      'conversations',
      'conv-1.age',
    ])
    expect(tombstonePath(DEV, 'conv-1')).toEqual([
      'zs-chats',
      'devices',
      DEV,
      'tombstones',
      'conv-1.age',
    ])
  })

  it('fans messages into a bucket so no directory grows unbounded', () => {
    const path = messagePath(DEV, UUID)
    expect(path).toHaveLength(6)
    expect(path[3]).toBe('messages')
    expect(path[4]).toMatch(/^[0-9a-f]{2}$/)
    expect(path[5]).toBe(`${UUID}.age`)
  })

  it('buckets deterministically and spreads across the space', () => {
    expect(bucketFor(UUID)).toBe(bucketFor(UUID))
    const seen = new Set(
      Array.from({ length: 400 }, (_, i) => bucketFor(`550e8400-e29b-41d4-a716-${i}`)),
    )
    // Not a distribution proof — just enough to catch a bucket function that
    // collapses everything into one directory.
    expect(seen.size).toBeGreaterThan(100)
  })

  it('buckets ids that do not start with hex, since nothing requires UUIDs', () => {
    expect(bucketFor('zzz-not-a-uuid')).toMatch(/^[0-9a-f]{2}$/)
  })
})

describe('mirror/paths — round-trip', () => {
  it('parses a conversation path back to its identity', () => {
    expect(parseRelPath(conversationPath(DEV, UUID))).toEqual({
      kind: 'conv',
      deviceId: DEV,
      recordId: UUID,
      conflict: false,
    })
  })

  it('parses a message path back to its identity', () => {
    expect(parseRelPath(messagePath(DEV, UUID))).toEqual({
      kind: 'msg',
      deviceId: DEV,
      recordId: UUID,
      conflict: false,
    })
  })

  it('parses a head path', () => {
    expect(parseRelPath(['zs-chats', 'devices', DEV, 'head.age'])).toEqual({
      kind: 'head',
      deviceId: DEV,
    })
  })

  it('rejects anything that is not recognisably ours', () => {
    expect(parseRelPath(['somewhere', 'else', 'a', 'b'])).toBeNull()
    expect(parseRelPath(['zs-chats', 'devices', DEV, 'unknown-dir', 'x.age'])).toBeNull()
    // A message filed without its bucket segment is mis-filed, not a message.
    expect(parseRelPath(['zs-chats', 'devices', DEV, 'messages', 'x.age'])).toBeNull()
    expect(parseRelPath(['zs-chats', 'devices', '', 'conversations', 'x.age'])).toBeNull()
  })
})

describe('mirror/paths — conflict copies', () => {
  it('recognises the shapes real sync clients produce', () => {
    expect(isConflictCopy(`${UUID} (conflicted copy 2026-08-21).age`)).toBe(true)
    expect(isConflictCopy(`${UUID} (Sam's conflicted copy 2026-08-21).age`)).toBe(true)
    expect(isConflictCopy(`${UUID} (1).age`)).toBe(true)
    expect(isConflictCopy(`${UUID}.sync-conflict-20260821-140233-ABCD123.age`)).toBe(true)
  })

  it('recovers the record id from a conflict copy so it can still be opened', () => {
    // The envelope AAD binds the logical record identity, not the path, so a
    // renamed duplicate must still decrypt — otherwise the sweeper could
    // never read (and therefore never safely retire) provider litter.
    expect(recordIdFromFileName(`${UUID} (conflicted copy 2026-08-21).age`)).toBe(UUID)
    expect(recordIdFromFileName(`${UUID} (1).age`)).toBe(UUID)
    expect(recordIdFromFileName(`${UUID}.sync-conflict-20260821-140233-ABCD123.age`)).toBe(UUID)
  })

  it('leaves an ordinary UUID filename completely alone', () => {
    // Regression guard: a conflict pattern broad enough to catch OneDrive's
    // `-DESKTOP-ABC123` suffix also matches a UUID's final group
    // (`…-446655440000`), which would file the record under a truncated id.
    // Recognising one fewer provider is the correct trade.
    expect(recordIdFromFileName(`${UUID}.age`)).toBe(UUID)
    expect(isConflictCopy(`${UUID}.age`)).toBe(false)
  })

  it('flags a conflict copy when parsing its path', () => {
    const parsed = parseRelPath(['zs-chats', 'devices', DEV, 'conversations', `${UUID} (1).age`])
    expect(parsed).toEqual({ kind: 'conv', deviceId: DEV, recordId: UUID, conflict: true })
  })
})

describe('mirror/paths — ignorable entries', () => {
  it("skips Chrome's in-progress write swap files", () => {
    // Reading a `.crswap` would mean parsing a file that is deliberately
    // half-written, on every single scan.
    expect(isIgnorableEntry('abc.age.crswap')).toBe(true)
  })

  it('skips the manifest, dotfiles, and anything not sealed', () => {
    expect(isIgnorableEntry('manifest.json')).toBe(true)
    expect(isIgnorableEntry('.DS_Store')).toBe(true)
    expect(isIgnorableEntry('notes.txt')).toBe(true)
    expect(isIgnorableEntry(`${UUID}.age`)).toBe(false)
  })
})
