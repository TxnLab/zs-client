import { describe, expect, it } from 'vitest'

import { formatStamp } from './clock'
import {
  isGcEligible,
  mergedStamps,
  resolveConversation,
  resolveMessage,
  suppressedConversationIds,
  type ConversationCandidate,
  type MessageCandidate,
  type TombstoneCandidate,
} from './merge'
import { CONVERSATION_REGISTERS, MESSAGE_REGISTERS, type ConversationStamps } from './types'
import type { ConversationRecord, MessageRecord } from '../schema'

const DEV_A = 'aaaa1111'
const DEV_B = 'bbbb2222'

function stamp(ms: number, deviceId: string, counter = 0): string {
  return formatStamp({ ms, counter }, deviceId)
}

function convRecord(id: string, encrypted: string): ConversationRecord {
  return {
    id,
    createdAt: '2026-08-01T00:00:00.000Z',
    updatedAt: '2026-08-01T00:00:00.000Z',
    dirty: false,
    encrypted,
  }
}

function msgRecord(id: string, encrypted: string): MessageRecord {
  return {
    id,
    conversationId: 'conv-1',
    role: 'assistant',
    createdAt: '2026-08-01T00:00:00.000Z',
    terminalReason: 'completed-clean',
    dirty: false,
    encrypted,
  }
}

function convCandidate(
  deviceId: string,
  stamps: Partial<ConversationStamps>,
  encrypted = `ct-${deviceId}`,
): ConversationCandidate {
  const base = stamp(1000, deviceId)
  return {
    deviceId,
    stamps: {
      title: stamps.title ?? base,
      pinnedAt: stamps.pinnedAt ?? base,
      systemPrompt: stamps.systemPrompt ?? base,
      body: stamps.body ?? base,
    },
    record: convRecord('conv-1', encrypted),
  }
}

function tombstone(
  deviceId: string,
  at: number,
  kind: 'conv' | 'msg' = 'conv',
): TombstoneCandidate {
  return {
    deviceId,
    stamp: stamp(at, deviceId),
    target: { kind, id: kind === 'conv' ? 'conv-1' : 'msg-1', at: '2026-08-01T00:00:00.000Z' },
  }
}

describe('mirror/merge — conversations', () => {
  it('returns null when there is nothing to merge', () => {
    expect(resolveConversation([], [])).toBeNull()
  })

  it('uses a single candidate verbatim', () => {
    const only = convCandidate(DEV_A, {})
    const res = resolveConversation([only], [])
    expect(res).toMatchObject({ outcome: 'dominating', winner: only })
  })

  it('picks the newest candidate when one dominates every register', () => {
    const older = convCandidate(DEV_A, {})
    const newer = convCandidate(DEV_B, {
      title: stamp(2000, DEV_B),
      pinnedAt: stamp(2000, DEV_B),
      systemPrompt: stamp(2000, DEV_B),
      body: stamp(2000, DEV_B),
    })
    const res = resolveConversation([older, newer], [])
    // Dominating means the caller can use the record byte-for-byte without
    // ever decrypting it — the fast path the whole design leans on.
    expect(res).toMatchObject({ outcome: 'dominating', winner: newer })
  })

  it('a rename on A and a pin on B BOTH survive', () => {
    // The trap this defuses: `conversationRenamed` and `conversationPinned`
    // deliberately do not bump `updatedAt`, so a merge keyed on it would
    // silently discard whichever edit it did not pick.
    const renamedOnA = convCandidate(DEV_A, { title: stamp(3000, DEV_A) })
    const pinnedOnB = convCandidate(DEV_B, { pinnedAt: stamp(3000, DEV_B) })

    const res = resolveConversation([renamedOnA, pinnedOnB], [])

    expect(res?.outcome).toBe('split')
    if (res?.outcome !== 'split') throw new Error('expected split')
    expect(res.winners.title).toBe(renamedOnA)
    expect(res.winners.pinnedAt).toBe(pinnedOnB)
  })

  it('a rename beats a concurrent write that did not touch the title', () => {
    // Both records carry an identical `updatedAt`; only the title register
    // moved. Anything keyed on the record body would lose the rename here.
    const renamed = convCandidate(DEV_A, { title: stamp(5000, DEV_A) })
    const bodyOnly = convCandidate(DEV_B, { body: stamp(4000, DEV_B) })

    const res = resolveConversation([renamed, bodyOnly], [])
    if (res?.outcome !== 'split') throw new Error('expected split')
    expect(res.winners.title).toBe(renamed)
    expect(res.winners.body).toBe(bodyOnly)
  })

  it('the merged stamp set is the per-register maximum, so a republish dominates both parents', () => {
    // This is what makes a split collapse instead of recurring forever: the
    // republished copy is strictly newer everywhere, so both parents become
    // GC-eligible and the next pass sees a single dominating candidate.
    const a = convCandidate(DEV_A, { title: stamp(3000, DEV_A) })
    const b = convCandidate(DEV_B, { pinnedAt: stamp(4000, DEV_B) })

    const res = resolveConversation([a, b], [])
    if (res?.outcome !== 'split') throw new Error('expected split')

    expect(res.stamps.title).toBe(stamp(3000, DEV_A))
    expect(res.stamps.pinnedAt).toBe(stamp(4000, DEV_B))

    const republished: ConversationCandidate = {
      deviceId: 'cccc3333',
      stamps: res.stamps,
      record: convRecord('conv-1', 'merged'),
    }
    expect(isGcEligible(a, [a, b, republished], CONVERSATION_REGISTERS)).toBe(true)
    expect(isGcEligible(b, [a, b, republished], CONVERSATION_REGISTERS)).toBe(true)
  })

  it('resolves identically regardless of candidate order', () => {
    // Two devices must reach the same answer without coordinating, and
    // directory listing order is not stable across providers.
    const a = convCandidate(DEV_A, { title: stamp(3000, DEV_A) })
    const b = convCandidate(DEV_B, { title: stamp(3000, DEV_B) })
    const forward = resolveConversation([a, b], [])
    const backward = resolveConversation([b, a], [])
    expect(forward).toEqual(backward)
  })
})

describe('mirror/merge — deletion always wins', () => {
  it('a tombstone beats a strictly NEWER edit, because deleting is a privacy action', () => {
    // Deliberately not "newest wins". If a user deletes a chat on their
    // laptop and their desktop then touches it, the chat must stay gone —
    // resurrecting it is a worse failure than losing the edit.
    const muchNewerEdit = convCandidate(DEV_B, {
      title: stamp(9_000_000, DEV_B),
      pinnedAt: stamp(9_000_000, DEV_B),
      systemPrompt: stamp(9_000_000, DEV_B),
      body: stamp(9_000_000, DEV_B),
    })
    const oldDelete = tombstone(DEV_A, 1)

    const res = resolveConversation([muchNewerEdit], [oldDelete])

    expect(res).toMatchObject({ outcome: 'deleted', tombstone: oldDelete })
  })

  it('a tombstone beats a newer edit for messages too', () => {
    const edited: MessageCandidate = {
      deviceId: DEV_B,
      stamps: { body: stamp(9_000_000, DEV_B) },
      record: msgRecord('msg-1', 'ct'),
    }
    const res = resolveMessage([edited], [tombstone(DEV_A, 1, 'msg')])
    expect(res?.outcome).toBe('deleted')
  })

  it('deletes even when no record copy remains anywhere', () => {
    expect(resolveConversation([], [tombstone(DEV_A, 1)])?.outcome).toBe('deleted')
  })

  it('a conversation tombstone suppresses that conversation wholesale', () => {
    // One tombstone per deleted chat, not one per turn: applying it goes
    // through `deleteConversationRecord`, which already cascades.
    const ids = suppressedConversationIds([tombstone(DEV_A, 1), tombstone(DEV_B, 2, 'msg')])
    expect(ids.has('conv-1')).toBe(true)
    expect(ids.size).toBe(1)
  })
})

describe('mirror/merge — messages', () => {
  it('takes the newest copy after an edit on another device', () => {
    // `userMessageEdited` rewrites items in place, so the same message id is
    // legitimately written by two devices over its lifetime.
    const original: MessageCandidate = {
      deviceId: DEV_A,
      stamps: { body: stamp(1000, DEV_A) },
      record: msgRecord('msg-1', 'original'),
    }
    const edited: MessageCandidate = {
      deviceId: DEV_B,
      stamps: { body: stamp(2000, DEV_B) },
      record: msgRecord('msg-1', 'edited'),
    }
    const res = resolveMessage([original, edited], [])
    expect(res).toMatchObject({ outcome: 'dominating', winner: edited })
  })
})

describe('mirror/merge — garbage collection', () => {
  const dominated = convCandidate(DEV_A, {})
  const dominator = convCandidate(DEV_B, {
    title: stamp(2000, DEV_B),
    pinnedAt: stamp(2000, DEV_B),
    systemPrompt: stamp(2000, DEV_B),
    body: stamp(2000, DEV_B),
  })

  it('collects a copy strictly dominated by another present copy', () => {
    expect(isGcEligible(dominated, [dominated, dominator], CONVERSATION_REGISTERS)).toBe(true)
  })

  it('never collects the copy holding a unique maximum', () => {
    // The safety property: every register's maximum is always held by at
    // least one present file, so two devices can never concurrently delete
    // the last holder of a maximum.
    expect(isGcEligible(dominator, [dominated, dominator], CONVERSATION_REGISTERS)).toBe(false)
  })

  it('never collects a split participant — neither copy dominates the other', () => {
    const a = convCandidate(DEV_A, { title: stamp(3000, DEV_A) })
    const b = convCandidate(DEV_B, { pinnedAt: stamp(3000, DEV_B) })
    expect(isGcEligible(a, [a, b], CONVERSATION_REGISTERS)).toBe(false)
    expect(isGcEligible(b, [a, b], CONVERSATION_REGISTERS)).toBe(false)
  })

  it('does not treat the union of several copies as a dominator', () => {
    // Dominance must come from ONE other file. Allowing the union would let
    // both halves of a split be collected, losing a register's maximum.
    //
    // The fixture is load-bearing and easy to get wrong. The target's device
    // id must sort BELOW both peers, and each peer must be strictly OLDER on
    // the register the other peer is newer on. Otherwise the target wins a
    // deviceId tie-break on some register, the union fails to dominate for
    // that unrelated reason, and a union-based implementation passes this
    // test — which is exactly what an earlier version of this fixture did.
    const target = convCandidate('aaaa0000', {})
    const newerTitle = convCandidate('bbbb2222', {
      title: stamp(5000, 'bbbb2222'),
      pinnedAt: stamp(500, 'bbbb2222'),
    })
    const newerPin = convCandidate('cccc3333', {
      pinnedAt: stamp(5000, 'cccc3333'),
      title: stamp(500, 'cccc3333'),
    })

    // Neither peer dominates on its own: each is older than the target on the
    // register the other one leads.
    expect(isGcEligible(target, [target, newerTitle, newerPin], CONVERSATION_REGISTERS)).toBe(false)
    // ...and the per-register union of the two IS newer everywhere, so this
    // assertion only holds for a single-dominator rule.
    expect(mergedStamps([newerTitle.stamps, newerPin.stamps], CONVERSATION_REGISTERS)).toEqual({
      title: stamp(5000, 'bbbb2222'),
      pinnedAt: stamp(5000, 'cccc3333'),
      systemPrompt: stamp(1000, 'cccc3333'),
      body: stamp(1000, 'cccc3333'),
    })
  })

  it('requires dominance to be STRICT — identical stamps collect nothing', () => {
    // Reachable in production: applying a peer's record writes that peer's
    // stamps into the local push state, so two devices legitimately hold
    // byte-identical stamps for one record. Without the strictness term each
    // would judge the other a dominator and both would delete their copy.
    const stamps = {
      title: stamp(1000, DEV_A),
      pinnedAt: stamp(1000, DEV_A),
      systemPrompt: stamp(1000, DEV_A),
      body: stamp(1000, DEV_A),
    }
    const mine: ConversationCandidate = { deviceId: DEV_A, stamps, record: convRecord('c', 'a') }
    const theirs: ConversationCandidate = { deviceId: DEV_B, stamps, record: convRecord('c', 'b') }

    expect(isGcEligible(mine, [mine, theirs], CONVERSATION_REGISTERS)).toBe(false)
    expect(isGcEligible(theirs, [mine, theirs], CONVERSATION_REGISTERS)).toBe(false)
  })

  it('never collects a copy on the strength of the device that wrote it', () => {
    const solo = convCandidate(DEV_A, {})
    expect(isGcEligible(solo, [solo], CONVERSATION_REGISTERS)).toBe(false)
  })

  it('ignores another copy claiming our own device id', () => {
    // Defence in depth for the self-exclusion guard: a stale or duplicated
    // entry under our own id must never license collecting our own file.
    const mine = convCandidate(DEV_A, {})
    const impostor = convCandidate(DEV_A, {
      title: stamp(9000, DEV_A),
      pinnedAt: stamp(9000, DEV_A),
      systemPrompt: stamp(9000, DEV_A),
      body: stamp(9000, DEV_A),
    })
    expect(isGcEligible(mine, [mine, impostor], CONVERSATION_REGISTERS)).toBe(false)
  })

  it('applies the same rule to single-register message copies', () => {
    const older: MessageCandidate = {
      deviceId: DEV_A,
      stamps: { body: stamp(1, DEV_A) },
      record: msgRecord('m', 'a'),
    }
    const newer: MessageCandidate = {
      deviceId: DEV_B,
      stamps: { body: stamp(2, DEV_B) },
      record: msgRecord('m', 'b'),
    }
    expect(isGcEligible(older, [older, newer], MESSAGE_REGISTERS)).toBe(true)
    expect(isGcEligible(newer, [older, newer], MESSAGE_REGISTERS)).toBe(false)
  })
})
