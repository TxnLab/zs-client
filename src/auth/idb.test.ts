import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'

import {
  armSessionWriters,
  deleteSession,
  disarmSessionWriters,
  getAllSessionRecords,
  getSession,
  isSessionLive,
  putSession,
  updateLastActivity,
  updateSelectedModel,
} from './idb.ts'
import { readPubSideSelection } from './pub-side-persist.ts'

// Stable credentialId fixtures. Real credentialIds are hex of the
// WebAuthn rawId; any unique string works in the IDB layer.
const CRED_A = '11aa'
const CRED_B = '22bb'

function fakeRecordWithoutSelection(): Omit<
  Parameters<typeof putSession>[1],
  'selectedOperatorId' | 'selectedModelId'
> {
  return {
    ciphertext: new Uint8Array([1]),
    nonce: new Uint8Array([2]),
    aad: new Uint8Array([3]),
    pkSession: new Uint8Array(32).fill(0xab),
    createdAt: 1700_000_000_000,
    lastActivityAt: 1700_000_000_000,
  }
}

beforeEach(async () => {
  await deleteSession(CRED_A)
  await deleteSession(CRED_B)
  // Re-arm between tests — deleteSession() disarms the latch, and
  // subsequent tests' setup writes (putSession to seed a record) need
  // it armed.
  armSessionWriters()
})

describe('selectedOperatorId / selectedModelId persistence', () => {
  it('round-trips both fields via putSession + getSession', async () => {
    await putSession(CRED_A, {
      ...fakeRecordWithoutSelection(),
      selectedOperatorId: 42n,
      selectedModelId: 'glm-4.6',
    })
    const back = await getSession(CRED_A)
    expect(back).not.toBeNull()
    expect(back!.selectedOperatorId).toBe(42n)
    expect(back!.selectedModelId).toBe('glm-4.6')
  })

  it('hydrates legacy records (no selection fields) as null on both — read-tolerance', async () => {
    // Persist a record whose pub shape predates the fields. The cast
    // simulates the on-disk shape an older client wrote.
    await putSession(CRED_A, fakeRecordWithoutSelection() as Parameters<typeof putSession>[1])
    const back = await getSession(CRED_A)
    expect(back).not.toBeNull()
    expect(back!.selectedOperatorId).toBeNull()
    expect(back!.selectedModelId).toBeNull()
  })

  it('hydrates Prompt-2-only records (operator-id but no model-id) as model-id null', async () => {
    await putSession(CRED_A, {
      ...fakeRecordWithoutSelection(),
      selectedOperatorId: 7n,
    })
    const back = await getSession(CRED_A)
    expect(back!.selectedOperatorId).toBe(7n)
    expect(back!.selectedModelId).toBeNull()
  })

  it('updateSelectedModel writes both fields atomically and round-trips', async () => {
    await putSession(CRED_A, {
      ...fakeRecordWithoutSelection(),
      selectedOperatorId: null,
      selectedModelId: null,
    })
    await updateSelectedModel(CRED_A, { operatorId: 13n, modelId: 'glm-4.7' })
    let back = await getSession(CRED_A)
    expect(back!.selectedOperatorId).toBe(13n)
    expect(back!.selectedModelId).toBe('glm-4.7')

    // Re-pick: same atomic write replaces both fields.
    await updateSelectedModel(CRED_A, { operatorId: 9n, modelId: 'gpt-4o' })
    back = await getSession(CRED_A)
    expect(back!.selectedOperatorId).toBe(9n)
    expect(back!.selectedModelId).toBe('gpt-4o')

    // Failure-mode (d): drop both to null.
    await updateSelectedModel(CRED_A, { operatorId: null, modelId: null })
    back = await getSession(CRED_A)
    expect(back!.selectedOperatorId).toBeNull()
    expect(back!.selectedModelId).toBeNull()
  })

  it('updateSelectedModel preserves unrelated fields (no put-with-stale)', async () => {
    await putSession(CRED_A, {
      ...fakeRecordWithoutSelection(),
      lastActivityAt: 1700_000_999_999,
      selectedOperatorId: null,
      selectedModelId: null,
    })
    await updateSelectedModel(CRED_A, { operatorId: 1n, modelId: 'm-x' })
    const back = await getSession(CRED_A)
    expect(back!.lastActivityAt).toBe(1700_000_999_999)
    expect(back!.selectedOperatorId).toBe(1n)
    expect(back!.selectedModelId).toBe('m-x')
  })

  it('updateSelectedModel is a no-op when no warm record is on disk', async () => {
    await deleteSession(CRED_A)
    armSessionWriters()
    await updateSelectedModel(CRED_A, { operatorId: 99n, modelId: 'whatever' })
    expect(await getSession(CRED_A)).toBeNull()
  })
})

describe('multi-credential collection — per-profile isolation', () => {
  it('records for distinct credentialIds coexist and round-trip independently', async () => {
    await putSession(CRED_A, {
      ...fakeRecordWithoutSelection(),
      selectedModelId: 'A-pick',
    })
    await putSession(CRED_B, {
      ...fakeRecordWithoutSelection(),
      pkSession: new Uint8Array(32).fill(0xcd),
      selectedModelId: 'B-pick',
    })

    const a = await getSession(CRED_A)
    const b = await getSession(CRED_B)
    expect(a!.selectedModelId).toBe('A-pick')
    expect(b!.selectedModelId).toBe('B-pick')
    expect(b!.pkSession[0]).toBe(0xcd)
  })

  it('coldStart for credential B does not clobber credential A', async () => {
    // Seed A as the "established" record.
    await putSession(CRED_A, {
      ...fakeRecordWithoutSelection(),
      selectedModelId: 'A-pick',
    })
    // Simulate coldStart for B: delete-B (disarms) → arm → put-B.
    await deleteSession(CRED_B)
    armSessionWriters()
    await putSession(CRED_B, {
      ...fakeRecordWithoutSelection(),
      pkSession: new Uint8Array(32).fill(0xcd),
      selectedModelId: 'B-pick',
    })
    expect((await getSession(CRED_A))!.selectedModelId).toBe('A-pick')
    expect((await getSession(CRED_B))!.selectedModelId).toBe('B-pick')
  })

  it('deleting credential A leaves credential B intact', async () => {
    await putSession(CRED_A, fakeRecordWithoutSelection())
    await putSession(CRED_B, {
      ...fakeRecordWithoutSelection(),
      pkSession: new Uint8Array(32).fill(0xcd),
    })
    await deleteSession(CRED_A)
    armSessionWriters()
    expect(await getSession(CRED_A)).toBeNull()
    expect(await getSession(CRED_B)).not.toBeNull()
  })

  it('getAllSessionRecords enumerates every registered credential', async () => {
    await putSession(CRED_A, fakeRecordWithoutSelection())
    await putSession(CRED_B, {
      ...fakeRecordWithoutSelection(),
      pkSession: new Uint8Array(32).fill(0xcd),
    })
    const all = await getAllSessionRecords()
    const keys = all.map((r) => r.key).sort()
    expect(keys).toEqual([CRED_A, CRED_B])
  })

  it('updateSelectedModel for credential A does not touch credential B', async () => {
    await putSession(CRED_A, fakeRecordWithoutSelection())
    await putSession(CRED_B, {
      ...fakeRecordWithoutSelection(),
      pkSession: new Uint8Array(32).fill(0xcd),
      selectedOperatorId: 99n,
      selectedModelId: 'b-original',
    })
    await updateSelectedModel(CRED_A, { operatorId: 1n, modelId: 'a-pick' })
    const b = await getSession(CRED_B)
    expect(b!.selectedOperatorId).toBe(99n)
    expect(b!.selectedModelId).toBe('b-original')
  })
})

describe('session-liveness latch — logout race', () => {
  // setWarmRecord(null) in session.clear() lands before the async
  // deleteSession(), opening a window where a warm-session writer (the
  // cold-start auto-pick in chat-view.tsx is the confirmed one; per-
  // conversation continuity sync and updateLastActivity are the same
  // class) could re-create the IDB sk_session / pkSession ciphertext
  // *after* the delete landed — leaving the prior account's encrypted
  // key material on disk after logout. The latch closes the race: any
  // writer that observes `disarmSessionWriters()` having run must bail.

  it('updateSelectedModel does not resurrect a record after deleteSession()', async () => {
    await putSession(CRED_A, {
      ...fakeRecordWithoutSelection(),
      selectedOperatorId: 1n,
      selectedModelId: 'old-account',
    })
    // Drive a warm-session writer concurrently with the delete. The
    // writer's read happens before the latch disarms, but its write
    // must observe the disarm and bail.
    const writer = updateSelectedModel(CRED_A, { operatorId: 2n, modelId: 'pick' })
    await deleteSession(CRED_A)
    await writer
    // Flush microtasks + any deferred work: drain the event loop, then
    // inspect the IDB store.
    for (let i = 0; i < 8; i++) await Promise.resolve()
    expect(await getSession(CRED_A)).toBeNull()
    expect(isSessionLive()).toBe(false)
  })

  it('updateSelectedModel bails when the latch is disarmed before the call', async () => {
    await putSession(CRED_A, {
      ...fakeRecordWithoutSelection(),
      selectedOperatorId: null,
      selectedModelId: null,
    })
    // Pre-disarm: simulates the clear() seam where the React-side
    // disarmSessionWriters() runs synchronously before any await,
    // ahead of a queued cold-start auto-pick effect that's about to
    // dispatch its updateSelectedModel call.
    disarmSessionWriters()
    await updateSelectedModel(CRED_A, { operatorId: 9n, modelId: 'auto-pick' })
    // The record on disk must be untouched — we are *not* asserting
    // emptiness here (deleteSession hasn't run in this test), only
    // that the writer didn't overwrite the latch-pre-disarm state.
    const back = await getSession(CRED_A)
    expect(back!.selectedOperatorId).toBeNull()
    expect(back!.selectedModelId).toBeNull()
  })

  it('updateLastActivity (watchdog persist) bails when disarmed', async () => {
    await putSession(CRED_A, {
      ...fakeRecordWithoutSelection(),
      lastActivityAt: 1700_000_000_000,
    })
    disarmSessionWriters()
    await updateLastActivity(CRED_A, 1800_000_000_000)
    const back = await getSession(CRED_A)
    expect(back!.lastActivityAt).toBe(1700_000_000_000)
  })

  it('putSession bails when disarmed (prevents create-style resurrection)', async () => {
    disarmSessionWriters()
    await putSession(CRED_A, {
      ...fakeRecordWithoutSelection(),
      selectedOperatorId: 42n,
      selectedModelId: 'should-not-land',
    })
    expect(await getSession(CRED_A)).toBeNull()
  })

  it('armSessionWriters() re-enables writes (cold-start / warm-start re-arm path)', async () => {
    disarmSessionWriters()
    armSessionWriters()
    await putSession(CRED_A, {
      ...fakeRecordWithoutSelection(),
      selectedOperatorId: 1n,
      selectedModelId: 'after-rearm',
    })
    expect(await getSession(CRED_A)).not.toBeNull()
    expect(isSessionLive()).toBe(true)
  })
})

// The per-selection attested-node pin. It is a SECURITY constraint carried in a
// user-preference blob, so both directions of its default matter: silently
// losing it routes a prompt to hardware the user excluded, and silently keeping
// it on a selection that no longer exists strands them with an empty candidate
// list and a banner they cannot clear.
describe('selectedRequireTee (the attested-node pin)', () => {
  async function seed(requireTee?: boolean): Promise<void> {
    await putSession(CRED_A, {
      ...fakeRecordWithoutSelection(),
      selectedOperatorId: 1n,
      selectedModelId: 'm',
      ...(requireTee === undefined ? {} : { selectedRequireTee: requireTee }),
    })
  }

  it('hydrates a legacy record as false — a constraint is never a default', async () => {
    await seed()
    expect((await getSession(CRED_A))!.selectedRequireTee).toBe(false)
  })

  it('round-trips true', async () => {
    await seed(true)
    await updateSelectedModel(CRED_A, { operatorId: 2n, modelId: 'n', requireTee: true })
    expect((await getSession(CRED_A))!.selectedRequireTee).toBe(true)
  })

  // The same preserve-on-undefined contract `autoMode` has, and for the same
  // reason: the internal-sync writers (per-conversation continuity, the
  // cold-start auto-pick, the stale re-point) own the pair, not the posture. A
  // default written here silently un-pins a selection the user constrained.
  it('preserves the stored value when the argument is omitted', async () => {
    await seed(true)
    await updateSelectedModel(CRED_A, { operatorId: 3n, modelId: 'other' })
    expect((await getSession(CRED_A))!.selectedRequireTee).toBe(true)
  })

  it('clears the pin on an explicit false', async () => {
    await seed(true)
    await updateSelectedModel(CRED_A, { operatorId: 3n, modelId: 'other', requireTee: false })
    expect((await getSession(CRED_A))!.selectedRequireTee).toBe(false)
  })

  // THE GUARD. A pin is a property of a selection, so clearing the pair clears
  // it — overriding the preserve-on-undefined rule above, which the clearing
  // callers rely on for `autoMode`. The stale-recovery drop writes both ids null
  // and names no posture; leave the pin live and it parks on a null pair, the
  // cold-start auto-pick commits a fresh UNPINNED row into it, and the
  // require-tee staleness arm calls that stale on the next render — a loop with
  // no user action that can end it.
  it('drops the pin when the pair is cleared, even though requireTee is omitted', async () => {
    await seed(true)
    await updateSelectedModel(CRED_A, { operatorId: null, modelId: null })
    expect((await getSession(CRED_A))!.selectedRequireTee).toBe(false)
  })

  // ...and not even an explicit true survives a null pair, so no caller can
  // reintroduce the loop by passing the flag through a clear.
  it('drops the pin on a cleared pair even when requireTee: true is passed', async () => {
    await seed(true)
    await updateSelectedModel(CRED_A, { operatorId: null, modelId: null, requireTee: true })
    expect((await getSession(CRED_A))!.selectedRequireTee).toBe(false)
  })

  // The localStorage mirror is what restores the selection after this profile's
  // own logout, so a pin that lived only in IDB would come back unpinned — the
  // badge on screen and the routing constraint disagreeing across one logout.
  it('mirrors the pin to localStorage, and agrees with IDB on a clear', async () => {
    await seed(true)
    await updateSelectedModel(CRED_A, { operatorId: 2n, modelId: 'n', requireTee: true })
    expect(readPubSideSelection(CRED_A)?.requireTee).toBe(true)
    await updateSelectedModel(CRED_A, { operatorId: null, modelId: null })
    expect(readPubSideSelection(CRED_A)?.requireTee).toBe(false)
  })

  // THE SECOND LEGACY DEFAULT, and the pair matters: `normalize`'s IDB fill above
  // is pinned, its localStorage twin was not, and the two agree today only because
  // both happen to be written correctly. Every blob the previous app version wrote
  // carries no `requireTee` key, so defaulting it ON would restore a pin the user
  // never chose on the first cold start after upgrade — and with no verdict yet in
  // a fresh tab, `resolveDispatchCandidates` returns nothing and the chat cannot
  // send at all, with no affordance explaining why.
  //
  // Written raw rather than through `writePubSideSelection`, because the writer
  // always emits the key — a legacy blob is only reachable by constructing one.
  it('reads a legacy localStorage blob with no requireTee key as false', () => {
    localStorage.setItem(
      `hayai:pubSideSelection:${CRED_A}`,
      JSON.stringify({ operatorId: '7', modelId: 'm', autoMode: false }),
    )
    const out = readPubSideSelection(CRED_A)
    // The rest of the blob still hydrates, so this is the pin defaulting and not
    // the parse bailing out.
    expect(out).toMatchObject({ operatorId: 7n, modelId: 'm', requireTee: false })
  })

  // A non-boolean is not a truthy pin. `'false'` is the one that bites: any
  // `Boolean(parsed.requireTee)` shortcut reads that string as ON, which is the
  // inverse of what the blob says.
  it('reads a non-boolean requireTee as false, whatever it coerces to', () => {
    for (const bad of ['true', 'false', 1, 0, {}, []]) {
      localStorage.setItem(
        `hayai:pubSideSelection:${CRED_A}`,
        JSON.stringify({ operatorId: '7', modelId: 'm', autoMode: false, requireTee: bad }),
      )
      expect(readPubSideSelection(CRED_A)?.requireTee).toBe(false)
    }
  })
})
