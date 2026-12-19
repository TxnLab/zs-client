import { useCallback, useEffect, useRef, useState } from 'react'

import { exportBucketConnection } from '../persistence/mirror/engine'
import {
  applyProvider,
  emptyS3Form,
  formFromConfig,
  type S3FormValues,
} from '../persistence/mirror/backends/s3/setup'
import type { S3ProviderId } from '../persistence/mirror/backends/s3/providers'
import { generateBucketName } from './bucket-name'
import { stepIdsForLane, type SyncLane, type SyncStepId } from './constants'

/**
 * The bucket name, generated once for the whole page session.
 *
 * Module-level, not component state, and for the same reason `/sync` reads its
 * fragment at module level: this route gets remounted underneath itself.
 * `HydrationGate` unmounts the outlet between the public key landing and the
 * content codec deriving, then mounts it again — and the name here has already
 * been carried into a provider console in another tab by then. Regenerating it
 * would leave the user having created `zs-abc12345` while the Keys screen
 * pre-fills `zs-xyz98765`, and the failure surfaces as `NoSuchBucket` against a
 * bucket they are looking at.
 */
let sessionBucketName: string | undefined

function currentBucketName(): string {
  sessionBucketName ??= generateBucketName()
  return sessionBucketName
}

/** Drop the generated name — on leaving after a connect, and between tests. */
export function forgetGeneratedBucketName(): void {
  sessionBucketName = undefined
}

/** The first step of a lane that actually renders something. */
function firstScreenOf(lane: SyncLane): SyncStepId {
  const ids = stepIdsForLane(lane)
  return ids.find((id) => id !== 'choose') ?? ids[0]
}

/**
 * Where the flow opens.
 *
 * Passed in, never derived here: the route reads it from the address (a scanned
 * fragment, a `?step=`) and the Settings dialog gets it from `openSyncSetup`'s
 * arguments. This hook has no opinion about URLs and never touches `location`,
 * which is what lets the same wizard run in both containers.
 */
export interface SyncFlowEntry {
  lane: SyncLane | null
  step: SyncStepId
  /**
   * Re-entry from the Storage card's **Fix →**, which lands on a bucket step
   * for a connection that already exists. Seeds the draft from it.
   */
  seedFromStored?: boolean
  /** An explicit partial draft. The secret is dropped — see `withoutSecret`. */
  seed?: Partial<S3FormValues>
}

/**
 * **The secret is never seeded, by any route in.**
 *
 * The codec can unseal it — that is how a stored config is read at all — but
 * `permission-lapsed` is precisely the case the seeded entry points exist for,
 * and it is the case where the user is replacing that key. A pre-filled secret
 * is then a stale value they must notice and clear before they can type the new
 * one, and a bearer credential sitting in a text field for no benefit at all.
 *
 * Enforced here rather than at each call site so a future caller cannot opt out
 * of it by accident.
 */
function withoutSecret(seed: Partial<S3FormValues> | undefined): Partial<S3FormValues> {
  if (!seed) return {}
  const { secretAccessKey: _dropped, ...rest } = seed
  return rest
}

export interface SyncFlow {
  lane: SyncLane | null
  step: SyncStepId
  draft: S3FormValues
  /** The generated name, offered on the console checklist and pre-filled on Keys. */
  bucketName: string
  /** Checklist items the user has ticked. Their own tracking; gates nothing. */
  ticks: ReadonlySet<string>
  chooseLane: (lane: SyncLane) => void
  goToStep: (step: SyncStepId) => void
  /** One step back along the lane's own list; out of the lane from its first step. */
  back: () => void
  setDraft: (patch: Partial<S3FormValues>) => void
  /** Re-seeds the vendor fields the preset owns, leaving typed values alone. */
  chooseProvider: (providerId: S3ProviderId) => void
  toggleTick: (id: string) => void
}

export function useSyncFlow(entry: SyncFlowEntry): SyncFlow {
  const [lane, setLane] = useState<SyncLane | null>(entry.lane)
  const [step, setStep] = useState<SyncStepId>(entry.step)
  const [ticks, setTicks] = useState<ReadonlySet<string>>(() => new Set<string>())
  const bucketName = currentBucketName()
  const [draft, setDraftState] = useState<S3FormValues>(() => ({
    ...emptyS3Form('filebase'),
    // The generated name belongs to setup — it is the bucket the user is about
    // to create. An entry that seeds from a stored connection is mending one
    // that exists, so it opens with no bucket rather than with a plausible
    // wrong one, and fills in when the read lands.
    bucket: entry.seedFromStored ? '' : bucketName,
    ...withoutSecret(entry.seed),
  }))

  // Seeding runs once per entry, and only for a re-entry that asked for it.
  // Guarded by a ref rather than by the effect's dependency list because the
  // read is async: a remount mid-flight would otherwise start a second read
  // whose result lands on top of whatever the user has typed since.
  //
  // The ref is the WHOLE guard, and deliberately so. This effect used to also
  // set `live = false` from its cleanup and drop the result — which meant that
  // React running an effect twice on one instance (mount → cleanup → mount, as
  // it does in dev) flipped the ref on the first run, discarded that run's read
  // from the cleanup, and returned early on the second. The connection was then
  // never seeded at all: the Fix → screens showed the freshly generated `zs-…`
  // instead of the bucket the user actually owns, and the checks ran against a
  // bucket that does not exist.
  //
  // Nothing is needed in its place. The ref lives on the component instance, so
  // a genuine remount gets a fresh one and reads again, and the read this
  // instance started can only ever reach this instance's state — where, after
  // an unmount, setting it is a no-op.
  const seeded = useRef(false)
  useEffect(() => {
    if (!entry.seedFromStored || seeded.current) return
    seeded.current = true
    void (async () => {
      const stored = await exportBucketConnection()
      if (!stored) return
      setDraftState((current) => ({
        ...formFromConfig(stored.config, stored.providerId),
        // The same rule `withoutSecret` enforces for an explicit seed, written
        // out here because `formFromConfig` returns a COMPLETE form and this
        // spread needs one. Both paths are pinned by tests.
        secretAccessKey: '',
        // Keep anything typed between mount and the read landing.
        ...(current.accessKeyId ? { accessKeyId: current.accessKeyId } : {}),
      }))
    })()
  }, [entry.seedFromStored])

  const chooseLane = useCallback((next: SyncLane) => {
    setLane(next)
    // The lane's first SCREEN, which is not the same as its first rail beat.
    // The bucket and folder lists open on `choose` — correctly, since the user
    // has just completed that step and the rail should show it done — but
    // `choose` has no screen inside a lane, so entering on it would leave the
    // user looking at the lane choice they just made.
    setStep(firstScreenOf(next))
  }, [])

  const back = useCallback(() => {
    const ids = stepIdsForLane(lane)
    const index = ids.indexOf(step)
    if (index > 0) {
      setStep(ids[index - 1])
      return
    }
    // The first step of a lane goes back OUT of the lane. Device 2 is the case
    // that needs it: its list has no `Choose` beat, so there is nothing behind
    // `Paste` to walk back to within the lane itself.
    setLane(null)
    setStep('choose')
  }, [lane, step])

  const setDraft = useCallback((patch: Partial<S3FormValues>) => {
    setDraftState((current) => ({ ...current, ...patch }))
  }, [])

  const chooseProvider = useCallback((providerId: S3ProviderId) => {
    setDraftState((current) => applyProvider(current, providerId))
  }, [])

  const toggleTick = useCallback((id: string) => {
    setTicks((current) => {
      const next = new Set(current)
      if (!next.delete(id)) next.add(id)
      return next
    })
  }, [])

  return {
    lane,
    step,
    draft,
    bucketName,
    ticks,
    chooseLane,
    goToStep: setStep,
    back,
    setDraft,
    chooseProvider,
    toggleTick,
  }
}
