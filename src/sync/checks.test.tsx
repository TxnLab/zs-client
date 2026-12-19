/* @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render } from '@testing-library/react'

import { checkRows, probeCopy, SyncChecks, type CheckId } from './checks'
import type { S3ConnectionTest } from '../persistence/mirror/backends/s3/setup'

afterEach(cleanup)

/** The row statuses in order, which is what nearly every case here is about. */
function statuses(test: S3ConnectionTest | null, inFlight: Parameters<typeof checkRows>[1] = null) {
  return Object.fromEntries(checkRows(test, inFlight).map((r) => [r.id, r.status])) as Record<
    CheckId,
    string
  >
}

describe('sync checks — the three rows that are one request', () => {
  it('spins Reachable, Keys accepted and CORS together, because they are one call', () => {
    // There is no separate reachability request and no separate key check. All
    // three are readings of the `list` call, so a UI that resolved them one at
    // a time would be animating a sequence that does not happen.
    expect(statuses(null, 'list')).toEqual({
      reachable: 'running',
      keys: 'running',
      cors: 'running',
      write: 'pending',
      delete: 'pending',
    })
  })

  it('turns all three green on a list that passed', () => {
    expect(statuses(null, 'write')).toMatchObject({
      reachable: 'passed',
      keys: 'passed',
      cors: 'passed',
      write: 'running',
    })
  })

  it('leaves Reachable and Keys accepted UNCHECKED when CORS blocks the list', () => {
    // The load-bearing case. A CORS rejection reaches JavaScript as a bare
    // TypeError — no status, no body — so at the moment it fails nobody knows
    // whether the host resolved or whether the keys would have been taken.
    // Painting those two green is inventing two results, and they are exactly
    // the two the user would go and act on.
    expect(statuses({ ok: false, failedStep: 'list', kind: 'blocked' })).toEqual({
      reachable: 'not-checked',
      keys: 'not-checked',
      cors: 'failed',
      write: 'not-checked',
      delete: 'not-checked',
    })
  })

  it('renders an unchecked row with no tick at all, not merely a dimmer one', () => {
    // `not-checked` and `passed` differing only by opacity would be a claim the
    // user reads as "passed, quietly". The absence of the glyph is the message,
    // so it is asserted structurally rather than through a class name.
    const { getByTestId } = render(
      <SyncChecks rows={checkRows({ ok: false, failedStep: 'list', kind: 'blocked' })} />,
    )
    expect(getByTestId('sync-check-reachable').querySelector('svg')).toBeNull()
    expect(getByTestId('sync-check-keys').querySelector('svg')).toBeNull()
    // The failing row does carry one, so the assertion above is not passing
    // because nothing anywhere renders a glyph.
    expect(getByTestId('sync-check-cors').querySelector('svg')).not.toBeNull()
  })

  it('blames the row each list failure is actually evidence about', () => {
    const owner = (test: S3ConnectionTest) => checkRows(test).find((r) => r.status === 'failed')?.id
    expect(owner({ ok: false, failedStep: 'list', kind: 'not-found' })).toBe('reachable')
    expect(owner({ ok: false, failedStep: 'list', kind: 'denied' })).toBe('keys')
    // A clock 15 minutes out is refused with a 403, so it looks like a key
    // problem and belongs on the key row — with the sentence that says it isn't.
    expect(owner({ ok: false, failedStep: 'list', kind: 'skew' })).toBe('keys')
    expect(owner({ ok: false, failedStep: 'list', kind: 'blocked' })).toBe('cors')
    // These reached the bucket and got an answer, which says nothing about the
    // keys or the CORS rule.
    expect(owner({ ok: false, failedStep: 'list', kind: 'locked' })).toBe('reachable')
    expect(owner({ ok: false, failedStep: 'list', kind: 'quota' })).toBe('reachable')
    expect(owner({ ok: false, failedStep: 'list', kind: 'other' })).toBe('reachable')
  })

  it('treats a failure that named no step as a failed list, not a passed run', () => {
    // `MirrorNotInstalled`, or a throw while building the client, arrives with
    // no `failedStep`. Reading that as "got all the way through" would paint
    // five green ticks above a red sentence.
    const rows = checkRows({ ok: false, kind: 'other', sourceName: 'MirrorNotInstalled' })
    expect(rows.some((r) => r.status === 'passed')).toBe(false)
    expect(rows.find((r) => r.status === 'failed')?.id).toBe('reachable')
  })
})

describe('sync checks — the steps after the list', () => {
  it('reports a write failure on Can write, with the list rows green behind it', () => {
    expect(statuses({ ok: false, failedStep: 'write', kind: 'denied' })).toEqual({
      reachable: 'passed',
      keys: 'passed',
      cors: 'passed',
      write: 'failed',
      delete: 'not-checked',
    })
  })

  it('reports a read-back failure on Can write too — a write that cannot be read did not write', () => {
    expect(statuses({ ok: false, failedStep: 'read', kind: 'not-found' })).toMatchObject({
      write: 'failed',
      delete: 'not-checked',
    })
  })

  it('keeps the read-back failure’s own sentence rather than the write one', () => {
    const rows = checkRows({
      ok: false,
      failedStep: 'read',
      kind: 'other',
      sourceName: 'ContentMismatch',
    })
    expect(rows.find((r) => r.id === 'write')?.detail).toContain('not storing objects verbatim')
  })

  it('reports a delete failure on Can delete, with everything before it green', () => {
    expect(statuses({ ok: false, failedStep: 'delete', kind: 'denied' })).toEqual({
      reachable: 'passed',
      keys: 'passed',
      cors: 'passed',
      write: 'passed',
      delete: 'failed',
    })
  })

  it('is all pending before anything has run, and all passed once it has', () => {
    expect(Object.values(statuses(null))).toEqual(Array(5).fill('pending'))
    expect(Object.values(statuses({ ok: true }))).toEqual(Array(5).fill('passed'))
  })

  it('advances Can write to running only once the list is behind it', () => {
    expect(statuses(null, 'read')).toMatchObject({ write: 'running', delete: 'pending' })
    expect(statuses(null, 'delete')).toMatchObject({ write: 'passed', delete: 'running' })
  })
})

describe('sync checks — a persistence failure is not a probe verdict', () => {
  it('leaves the rows alone for a failure that named no step after a passing run', () => {
    // `connectBucket`'s post-probe catch fires when SAVING the connection or
    // running the first pass throws — after all four probe steps have already
    // passed — and it returns no `failedStep`. Feeding that through the rows
    // paints "Reachable ✗" over a bucket that answered every single request.
    // The route sends it to the error line instead; this pins what the rows
    // would have said, so the two cannot drift back together.
    const persistenceFailure: S3ConnectionTest = {
      ok: false,
      kind: 'other',
      sourceName: 'InvalidStateError',
    }
    expect(checkRows(persistenceFailure).find((r) => r.status === 'failed')?.id).toBe('reachable')
    // …which is exactly why it must not be rendered as one.
    expect(probeCopy(persistenceFailure)).toContain('InvalidStateError')
  })
})

describe('sync checks — where Fix goes', () => {
  function fixFor(test: S3ConnectionTest) {
    return checkRows(test).find((r) => r.status === 'failed')?.fix
  }

  it('sends a missing bucket to the bucket field and a rejected key to the key field', () => {
    expect(fixFor({ ok: false, failedStep: 'list', kind: 'not-found' })).toEqual({
      step: 'keys',
      field: 'bucket',
    })
    expect(fixFor({ ok: false, failedStep: 'list', kind: 'denied' })).toEqual({
      step: 'keys',
      field: 'accessKeyId',
    })
  })

  it('sends both CORS failures to the console step, which is where the rule is applied', () => {
    expect(fixFor({ ok: false, failedStep: 'list', kind: 'blocked' })).toEqual({ step: 'console' })
    expect(fixFor({ ok: false, failedStep: 'write', kind: 'blocked' })).toEqual({ step: 'console' })
  })

  it('sends the region trap to the region field, not to the row it landed on', () => {
    // A wrong signing region answers 400 `AuthorizationHeaderMalformed`, which
    // reads as a credential problem. Following the row's own name would send
    // the user to regenerate a key pair that was never wrong — and they would
    // get the identical error back.
    const fix = fixFor({
      ok: false,
      failedStep: 'list',
      kind: 'other',
      sourceName: 'AuthorizationHeaderMalformed',
    })
    expect(fix).toEqual({ step: 'keys', field: 'region', advanced: true })
  })

  it('offers no Fix on a lane that has no step to jump back to', () => {
    // Device 2 pasted a string; there is no provider screen behind it.
    const { queryByTestId } = render(
      <SyncChecks rows={checkRows({ ok: false, failedStep: 'list', kind: 'denied' })} />,
    )
    expect(queryByTestId('sync-check-fix-keys')).toBeNull()
  })

  it('hands the caller the failing row’s target when there is one', () => {
    const onFix = vi.fn()
    const { getByTestId } = render(
      <SyncChecks
        rows={checkRows({ ok: false, failedStep: 'list', kind: 'blocked' })}
        onFix={onFix}
      />,
    )
    fireEvent.click(getByTestId('sync-check-fix-cors'))
    expect(onFix).toHaveBeenCalledWith({ step: 'console' })
  })
})

describe('probeCopy — the same code at a different step is different advice', () => {
  it('reads a failure with no step named the same way the rows do', () => {
    // The two apply the same `?? 'list'` default, and they have to. A
    // `not-found` with no step blames the Reachable row; a sentence saying "the
    // test object was gone by the time it was read back" underneath it is the
    // report contradicting itself about which step even ran.
    const noStep: S3ConnectionTest = { ok: false, kind: 'not-found' }
    expect(checkRows(noStep).find((r) => r.status === 'failed')?.id).toBe('reachable')
    expect(probeCopy(noStep)).toContain('No bucket by that name')
  })

  it('names the region rather than the keys when the signature is refused over it', () => {
    const copy = probeCopy({
      ok: false,
      failedStep: 'list',
      kind: 'other',
      sourceName: 'AuthorizationHeaderMalformed',
    })
    expect(copy).toContain('region')
    expect(copy).not.toContain('Failed while trying to')
  })

  it('says which of the three a partial CORS rule stops short of', () => {
    // Read-only and upload-only presets are real and common, and sending the
    // user back to re-check a rule that is three-quarters right wastes the one
    // piece of information the failure carried.
    const write = probeCopy({ ok: false, failedStep: 'write', kind: 'blocked' })
    const del = probeCopy({ ok: false, failedStep: 'delete', kind: 'blocked' })
    expect(write).not.toBe(del)
    expect(write).toContain('not write to it')
    expect(del).toContain('but not delete')
    // In the user's terms, not the preflight's. The method names are what the
    // browser refused; they are not a switch anyone can go and find.
    expect(write).not.toContain('PUT')
    expect(del).not.toContain('DELETE')
  })

  it('separates write from delete, which are different permissions', () => {
    const write = probeCopy({ ok: false, failedStep: 'write', kind: 'denied' })
    const del = probeCopy({ ok: false, failedStep: 'delete', kind: 'denied' })
    expect(write).not.toBe(del)
    expect(del).toContain('not delete')
  })
})
