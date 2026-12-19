import { Check, X } from 'lucide-react'

import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import type { S3ConnectionTest, S3ProbeStep } from '../persistence/mirror/backends/s3/setup'
import type { SyncStepId } from './constants'

// What the connection probe found, said in terms of what the user can change.
//
// Shared by the setup form, the `/sync` wizard and the handoff route: all three
// connect a bucket, all three fail in the same handful of ways, and a second
// copy of this table would be a second vocabulary for one set of reason codes.

const PROBE_LABELS: Record<S3ProbeStep, string> = {
  list: 'List the bucket',
  write: 'Write a test object',
  read: 'Read it back',
  delete: 'Delete it',
}

/**
 * What went wrong, in terms of the thing the user can change.
 *
 * Keyed on the step as well as the kind because the same failure means
 * different things at different points: a 403 on the first step is "these keys
 * cannot see this bucket", the same 403 on the second is "these keys are
 * read-only", and telling a user with read-only keys to check their keys sends
 * them to regenerate a pair that was never the problem.
 */
export function probeCopy(test: S3ConnectionTest): string {
  if (test.ok) return 'All four checks passed. This bucket is ready.'
  // The same `?? 'list'` `checkRows` applies, and it has to be the same one.
  // A failure can arrive with no step — `MirrorNotInstalled`, a throw while
  // building the client, or `connectBucket`'s post-probe catch — and reading
  // that as "not the first step" put the row and the sentence into open
  // disagreement: `not-found` with no step blamed the Reachable row while this
  // said "the test object was gone by the time it was read back".
  const step = test.failedStep ?? 'list'
  switch (test.kind) {
    case 'blocked':
      // A rule that covers the earlier steps and not this one is a real and
      // common state — several providers ship read-only and upload-only presets
      // whose method list stops short of DELETE — so say which of the three is
      // missing rather than sending the user back to re-check a rule that is
      // three-quarters right.
      if (step && step !== 'list') {
        // Said as the thing the user was trying to do, not as the HTTP method
        // the preflight named. "The browser refused this step, so the rule
        // reaches the earlier ones but not PUT" is three pieces of jargon
        // explaining a mechanism to someone who needs to know which switch to
        // throw — and this string is `probeCopy`'s, so it is also what the
        // Fix → path shows once it has taken them to the console.
        const refused =
          step === 'write'
            ? 'Your bucket lets this app read it but not write to it.'
            : step === 'read'
              ? 'Your bucket took the upload but will not let this app read it back.'
              : 'Your bucket lets this app read and write but not delete.'
        return `${refused} Its CORS rule has to allow reading, writing and deleting — a read-only or upload-only preset stops short of that.`
      }
      // The trailing clause used to point at `bucket-setup-guide.tsx`'s
      // `<summary>`, which is gone with the guide. The rule is now on the
      // Console step, which the Fix button beside this row already goes to —
      // so the sentence says what is wrong and the affordance says where.
      return 'The browser refused to send the request, which is nearly always a missing CORS rule on the bucket.'
    case 'skew':
      return 'This device’s clock is more than 15 minutes off. Signed requests are rejected for that alone — correct the clock and try again; the keys are probably fine.'
    case 'denied':
      if (step === 'list') {
        return 'The bucket rejected the credentials, or they are not allowed to list its contents. Listing is not optional here — it is how this device finds what your other devices wrote.'
      }
      if (step === 'write') {
        return 'The credentials can read this bucket but not write to it. Give the key object write permission, or use a key that has it.'
      }
      if (step === 'delete') {
        return 'The credentials can read and write but not delete. Give the key object delete permission, or use a key that has it — deleting a chat has to actually remove it.'
      }
      return 'The bucket rejected the credentials.'
    case 'not-found':
      return step === 'list'
        ? 'No bucket by that name at this endpoint. Check the bucket name, and check that the endpoint belongs to the account that owns it.'
        : 'The test object was gone by the time it was read back.'
    case 'locked':
      return 'The service asked us to slow down. Wait a moment and try again.'
    case 'quota':
      return 'The bucket is full.'
    default:
      // The region trap. A wrong signing region answers 400 with this code,
      // which reads as a credential problem and is not one — the user goes and
      // regenerates a key pair that was never wrong, and gets the identical
      // error. Named here rather than left to the generic arm because the
      // field to change is not the one the message points at.
      if (test.sourceName === 'AuthorizationHeaderMalformed') {
        return 'The signature was rejected over the region, not the keys. Check the region: Filebase and Cloudflare R2 both want `auto`, and Amazon S3 wants the bucket’s own region.'
      }
      if (test.sourceName === 'ContentMismatch') {
        return 'The bucket returned different bytes than were written to it. Whatever is on the other end is not storing objects verbatim, so it is not safe to sync to.'
      }
      return test.sourceName
        ? `Failed while trying to ${PROBE_LABELS[step ?? 'list'].toLowerCase()} (${test.sourceName}).`
        : `Failed while trying to ${PROBE_LABELS[step ?? 'list'].toLowerCase()}.`
  }
}

export type CheckId = 'reachable' | 'keys' | 'cors' | 'write' | 'delete'

export type CheckStatus =
  /** Nothing has run yet. */
  | 'pending'
  /** Its request is in flight. */
  | 'running'
  | 'passed'
  | 'failed'
  /**
   * The run happened and this row learned nothing.
   *
   * Distinct from `pending`, which means no run has started. Renders the same
   * — no tick — and the difference is the whole of correction 1: after a
   * CORS-blocked `list`, "Reachable" is not pending and it is certainly not
   * passed. Nobody knows.
   */
  | 'not-checked'

export interface CheckFix {
  step: SyncStepId
  field?: 'bucket' | 'accessKeyId' | 'region'
  /** The region lives behind the Advanced disclosure, so the jump has to open it. */
  advanced?: boolean
}

export interface CheckRow {
  id: CheckId
  label: string
  status: CheckStatus
  /** Only on the failed row. */
  detail?: string
  fix?: CheckFix
}

/** The README's five labels, in order. They carry the Fix mapping. */
const CHECK_LABELS: Record<CheckId, string> = {
  reachable: 'Reachable',
  keys: 'Keys accepted',
  cors: 'CORS allows this app',
  write: 'Can write',
  delete: 'Can delete',
}

const CHECK_ORDER: readonly CheckId[] = ['reachable', 'keys', 'cors', 'write', 'delete']

/**
 * The three rows that are one request.
 *
 * `Reachable`, `Keys accepted` and `CORS allows this app` are three readings of
 * the single `list` call, not three calls. A CORS-blocked fetch rejects with a
 * bare `TypeError` — no status, no body — so at the moment it fails we know
 * nothing about whether the host resolved or whether the keys would have been
 * accepted. Rendering the first two green above a red third would be inventing
 * two results, and they are exactly the two a user would then act on.
 */
const LIST_ROWS: readonly CheckId[] = ['reachable', 'keys', 'cors']

/** Which of the three the `list` failure is actually evidence about. */
function listFailureOwner(test: S3ConnectionTest): CheckId {
  switch (test.kind) {
    case 'not-found':
      return 'reachable'
    case 'denied':
    case 'skew':
      return 'keys'
    case 'blocked':
      return 'cors'
    // `locked`, `quota`, `transient`, `other` and a failure with no kind at all
    // reach the bucket without saying anything about the keys or the CORS rule,
    // so they belong to the row that means "we got an answer".
    default:
      return 'reachable'
  }
}

function fixFor(id: CheckId, test: S3ConnectionTest | null): CheckFix | undefined {
  // The region trap answers 400 on `list`, so it lands on whichever of the
  // first two rows owns it — and in both cases the field to change is the
  // region, behind Advanced, not the one the row is named after.
  if (test && !test.ok && test.sourceName === 'AuthorizationHeaderMalformed') {
    if (id === 'reachable' || id === 'keys')
      return { step: 'keys', field: 'region', advanced: true }
  }
  switch (id) {
    case 'reachable':
      return { step: 'keys', field: 'bucket' }
    case 'keys':
      return { step: 'keys', field: 'accessKeyId' }
    case 'cors':
    case 'write':
      return { step: 'console' }
    case 'delete':
      return { step: 'keys' }
  }
}

/**
 * The five rows, as a pure function of the probe's result and what is in flight.
 *
 * `inFlightStep` is what the probe's `onStep` callback reports; `test` is null
 * until it returns. Keeping this pure is what lets the correction-1 states be
 * tested without a bucket, a fetch or a clock.
 */
export function checkRows(
  test: S3ConnectionTest | null,
  inFlightStep: S3ProbeStep | null = null,
): CheckRow[] {
  const status = (id: CheckId): CheckStatus => {
    if (test?.ok) return 'passed'

    if (test && !test.ok) {
      // A failure can arrive with no step at all — `MirrorNotInstalled`, or a
      // throw while building the client. Treating that as "got all the way
      // through" would paint four green ticks above a red sentence, which is
      // the invisible failure this whole report exists to prevent.
      const failed = test.failedStep ?? 'list'
      if (failed === 'list') {
        return LIST_ROWS.includes(id)
          ? id === listFailureOwner(test)
            ? 'failed'
            : 'not-checked'
          : 'not-checked'
      }
      if (LIST_ROWS.includes(id)) return 'passed'
      // `read` reports on `Can write`: a write that cannot be read back did not
      // really write. `Can delete` is the only row `delete` speaks for.
      if (failed === 'delete') return id === 'delete' ? 'failed' : 'passed'
      return id === 'write' ? 'failed' : 'not-checked'
    }

    if (inFlightStep === null) return 'pending'
    if (LIST_ROWS.includes(id)) return inFlightStep === 'list' ? 'running' : 'passed'
    if (id === 'write') {
      if (inFlightStep === 'list') return 'pending'
      return inFlightStep === 'delete' ? 'passed' : 'running'
    }
    return inFlightStep === 'delete' ? 'running' : 'pending'
  }

  return CHECK_ORDER.map((id) => {
    const rowStatus = status(id)
    const row: CheckRow = { id, label: CHECK_LABELS[id], status: rowStatus }
    if (rowStatus === 'failed' && test && !test.ok) {
      row.detail = probeCopy(test)
      row.fix = fixFor(id, test)
    }
    return row
  })
}

function CheckGlyph({ status }: { status: CheckStatus }) {
  if (status === 'passed') {
    return (
      <span className="grid size-5 shrink-0 place-items-center rounded-full bg-primary text-primary-foreground">
        <Check aria-hidden className="size-3 [stroke-width:3]" />
      </span>
    )
  }
  if (status === 'failed') {
    return (
      <span className="grid size-5 shrink-0 place-items-center rounded-full border-[1.5px] border-destructive bg-[color-mix(in_srgb,var(--destructive)_18%,transparent)] text-destructive">
        <X aria-hidden className="size-3 [stroke-width:3]" />
      </span>
    )
  }
  if (status === 'running') {
    // A static ring outside the motion query, spinning inside it — so reduced
    // motion still gets a row that reads as "in flight" rather than as pending.
    return (
      <span
        aria-hidden
        className="size-5 shrink-0 rounded-full border-2 border-(--zs-line) border-t-(--zs-accent) motion-safe:animate-spin"
      />
    )
  }
  return (
    <span aria-hidden className="size-5 shrink-0 rounded-full border-[1.5px] border-(--zs-line)" />
  )
}

function FixButton({
  id,
  fix,
  onFix,
}: {
  id: CheckId
  fix: CheckFix
  onFix: (fix: CheckFix) => void
}) {
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className="h-7 self-start rounded-full px-3 text-[12.5px]"
      data-testid={`sync-check-fix-${id}`}
      onClick={() => onFix(fix)}
    >
      Fix →
    </Button>
  )
}

export function SyncChecks({
  rows,
  onFix,
  className,
}: {
  rows: readonly CheckRow[]
  /** Absent on the device-2 lane, which has no step to jump back to. */
  onFix?: (fix: CheckFix) => void
  className?: string
}) {
  return (
    <ul className={cn('flex flex-col', className)} data-testid="sync-checks">
      {rows.map((row) => (
        <li
          key={row.id}
          data-testid={`sync-check-${row.id}`}
          data-state={row.status}
          className={cn(
            'flex gap-3 border-b border-(--zs-line) py-[13px] last:border-b-0',
            (row.status === 'pending' || row.status === 'not-checked') && 'opacity-45',
          )}
        >
          <CheckGlyph status={row.status} />
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <span
              className={cn(
                'text-sm',
                row.status === 'failed' ? 'text-destructive' : 'text-foreground',
              )}
            >
              {row.label}
            </span>
            {row.detail ? (
              <p
                data-testid={`sync-check-detail-${row.id}`}
                className="text-[12.5px] leading-[1.55] text-muted-foreground"
              >
                {row.detail}
              </p>
            ) : null}
            {row.fix && onFix ? <FixButton id={row.id} fix={row.fix} onFix={onFix} /> : null}
          </div>
        </li>
      ))}
    </ul>
  )
}
