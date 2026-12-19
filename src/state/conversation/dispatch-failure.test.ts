import { type Kind, NodeReply, ZsError } from '@txnlab/zerosignal'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fromZsError, ZsServerError } from '../../stream/error-catalog.ts'
import { ContextWindowExceededError } from '../../chat/context-window.ts'
import {
  type DispatchFailure,
  classifyDispatchFailure,
  shouldResweepDispatch,
} from './dispatch-failure.ts'

// The client's dispatch-failure rules as they stand. Rows marked DRIFT differ
// from the proxy's verdict (proto/go/zs/candidate_verdict.go) and are pinned so
// that closing each gap shows up here as a deliberate diff.

function server(code: string | null, status: number, retryAfterMs?: number) {
  return new ZsServerError({ code, message: code ?? 'error', status, retryAfterMs })
}

const want = (
  terminal: boolean,
  transient: boolean,
  strike: boolean,
  hintMs = 0,
  sizeRefused = false,
): DispatchFailure => ({
  terminal,
  transient,
  strike,
  hintMs,
  sizeRefused,
})

afterEach(() => {
  vi.unstubAllEnvs()
})

// A failure with no SDK error behind it, decided by the proxy's rule on its
// status and code. The client raises a few of these itself; the rest of the
// rows pin the shared rule for codes only the SDK now delivers.
describe('classifyDispatchFailure', () => {
  const cases: { name: string; err: unknown; usePrivacy: boolean; want: DispatchFailure }[] = [
    // Request-shape faults stop the failover and never strike.
    {
      name: 'chat_unauthenticated is terminal',
      err: server('chat_unauthenticated', 401),
      usePrivacy: false,
      want: want(true, false, false),
    },
    {
      name: 'free_quota_exhausted is terminal',
      err: server('free_quota_exhausted', 403),
      usePrivacy: false,
      want: want(true, false, false),
    },
    {
      name: 'payer_not_opted_in is terminal',
      err: server('payer_not_opted_in', 403),
      usePrivacy: false,
      want: want(true, false, false),
    },
    // A size refusal fails over, since another operator's window may be larger,
    // and is flagged so the loops surface it only when none can serve.
    {
      name: 'context_length_exceeded fails over as a size refusal',
      err: server('context_length_exceeded', 400),
      usePrivacy: false,
      want: want(false, false, false, 0, true),
    },
    {
      name: "the pipeline's own window check is a size refusal too",
      err: new ContextWindowExceededError(),
      usePrivacy: false,
      want: want(false, false, false, 0, true),
    },
    // The proxy reads a sizing code as a size refusal only on its 400.
    {
      name: 'context_length_exceeded on another status is a plain refusal',
      err: server('context_length_exceeded', 502),
      usePrivacy: false,
      want: want(false, false, false),
    },
    // DRIFT: the proxy fails over on any other coded refusal, these included.
    ...[
      'max_output_required',
      'admission_tag_invalid',
      'payment_verification_failed',
      'algorand_payment_failed',
    ].map((code) => ({
      name: `${code} is terminal`,
      err: server(code, 400),
      usePrivacy: false,
      want: want(true, false, false),
    })),

    // Weather.
    {
      name: 'direct: a code-less 503 is weather and strikes',
      err: server(null, 503),
      usePrivacy: false,
      want: want(false, true, true),
    },
    {
      name: 'with privacy on, a code-less 502 is weather and nobody’s',
      err: server(null, 502),
      usePrivacy: true,
      want: want(false, true, false),
    },
    // Weather's Retry-After paces the sweeps, uncapped short of a day, as the
    // proxy's transient hint is; nothing else's does.
    {
      name: 'weather carries its Retry-After as the hint',
      err: server(null, 503, 600_000),
      usePrivacy: false,
      want: want(false, true, true, 600_000),
    },
    {
      name: "a refusal's Retry-After is no hint",
      err: server('provider_unavailable', 503, 20_000),
      usePrivacy: false,
      want: want(false, false, false, 0),
    },
    {
      name: "a 429's Retry-After is no sweep hint",
      err: server('no_capacity', 429, 20_000),
      usePrivacy: false,
      want: want(false, false, false, 0),
    },
    {
      name: "relayed: relay_busy is the relay's",
      err: server('relay_busy', 503),
      usePrivacy: true,
      want: want(false, true, false),
    },
    {
      name: "relayed: relay_upstream_unreachable is the target's",
      err: server('relay_upstream_unreachable', 502),
      usePrivacy: true,
      want: want(false, true, true),
    },
    {
      name: 'a coded status-0 error is classified on its code',
      err: server('invalid_reserve', 0),
      usePrivacy: false,
      want: want(false, false, false),
    },

    // Load refusals: a busy node is healthy.
    {
      name: 'a 429 never strikes',
      err: server('no_capacity', 429),
      usePrivacy: false,
      want: want(false, false, false),
    },
    // Any 429 is a refusal, whatever its code, as the proxy's BusyError is:
    // not weather, so it ends the sweeps.
    {
      name: 'a code-less 429 is a refusal, not weather',
      err: server(null, 429, 20_000),
      usePrivacy: false,
      want: want(false, false, false),
    },
    {
      name: "a relay's 429 is a refusal, not weather",
      err: server('relay_busy', 429),
      usePrivacy: true,
      want: want(false, false, false),
    },

    // Only weather strikes, as in the proxy: a considered refusal fails over
    // without one, the client's own (invalid_reserve) included.
    {
      name: 'provider_unavailable is a refusal, no strike',
      err: server('provider_unavailable', 503),
      usePrivacy: false,
      want: want(false, false, false),
    },
    {
      name: 'invalid_payer_sig is a refusal, no strike',
      err: server('invalid_payer_sig', 401),
      usePrivacy: false,
      want: want(false, false, false),
    },
    {
      name: 'commit_k_mismatch is a refusal, no strike',
      err: server('commit_k_mismatch', 502),
      usePrivacy: true,
      want: want(false, false, false),
    },
    {
      name: 'invalid_reserve is a refusal, no strike',
      err: server('invalid_reserve', 200),
      usePrivacy: false,
      want: want(false, false, false),
    },
    {
      name: 'a code-less 4xx is a refusal, no strike',
      err: server(null, 404),
      usePrivacy: false,
      want: want(false, false, false),
    },
    // A seal the node rejected: the node answered, so no strike.
    {
      name: 'a rejected seal is a refusal, no strike',
      err: server('bad_reserve_envelope', 400),
      usePrivacy: true,
      want: want(false, false, false),
    },

    // Status-less client errors are refusals, never weather, and never strike,
    // as an error of no known type doesn't in the proxy.
    {
      name: 'a status-less coded error is a refusal, no strike',
      err: new ZsServerError({ code: 'image_generation_requires_funds', message: 'x' }),
      usePrivacy: false,
      want: want(false, false, false),
    },
    {
      name: 'a plain error is a refusal, no strike',
      err: new Error('boom'),
      usePrivacy: false,
      want: want(false, false, false),
    },
  ]

  for (const c of cases) {
    it(c.name, () => {
      expect(classifyDispatchFailure(c.err, c.usePrivacy)).toEqual(c.want)
    })
  }

  // pipeline.ts raises these with no status: the node was never contacted.
  it.each(['1', '0'])('never strikes for a connector policy refusal (connectors %s)', (flag) => {
    vi.stubEnv('VITE_ZS_CONNECTORS', flag)
    for (const code of ['connector_attested_required', 'connector_attestation_pending']) {
      const err = new ZsServerError({ code, message: 'refused' })
      expect(classifyDispatchFailure(err, false)).toEqual(want(false, false, false))
    }
  })
})

describe('shouldResweepDispatch — client outer-sweep gate (proxy parity)', () => {
  const base = {
    paymentCommitted: false,
    terminalDispatched: false,
    anyTransient: true,
    hadRefusal: false,
    nextSweep: 1,
  }

  it('re-sweeps when the pass was pure transient weather and budget remains', () => {
    expect(shouldResweepDispatch(base)).toBe(true)
  })

  it('never re-sweeps after payment committed — the hard escrow invariant', () => {
    expect(shouldResweepDispatch({ ...base, paymentCommitted: true })).toBe(false)
  })

  it('does not re-sweep once a terminal was dispatched (user abort / clean finish)', () => {
    expect(shouldResweepDispatch({ ...base, terminalDispatched: true })).toBe(false)
  })

  it('does not re-sweep a pass with a considered refusal (an answer, not weather)', () => {
    // Mirrors the proxy: any provider_unavailable / terminal-code refusal ends
    // the sweeps even if other candidates were merely transient.
    expect(shouldResweepDispatch({ ...base, hadRefusal: true })).toBe(false)
  })

  it('does not re-sweep when no candidate failed transiently', () => {
    expect(shouldResweepDispatch({ ...base, anyTransient: false })).toBe(false)
  })

  it('stops after SWEEPS passes', () => {
    // nextSweep 1,2,3 allowed (SWEEPS=4); 4 is out of budget.
    expect(shouldResweepDispatch({ ...base, nextSweep: 3 })).toBe(true)
    expect(shouldResweepDispatch({ ...base, nextSweep: 4 })).toBe(false)
  })
})

describe('classifyDispatchFailure on a turn the SDK ran', () => {
  const sdk = (kind: Kind, code: string, init: { retryAfter?: number; status?: number } = {}) =>
    fromZsError(
      new ZsError({
        kind,
        code,
        message: code,
        retryAfter: init.retryAfter,
        cause: init.status === undefined ? undefined : new NodeReply(init.status),
      }),
    )

  it.each<{ name: string; err: ZsServerError; want: DispatchFailure }>([
    // The SDK has spent its busy retries; another sweep would only repeat them.
    {
      name: 'busy fails over and ends the sweeps',
      err: sdk('busy', 'operators_busy', { retryAfter: 2_000 }),
      want: want(false, false, false),
    },
    {
      name: 'a full slot pool fails over and ends the sweeps',
      err: sdk('busy', 'mbr_pool_exhausted', { retryAfter: 2_000 }),
      want: want(false, false, false),
    },
    {
      name: 'unreachable is weather, paced by its Retry-After',
      err: sdk('unreachable', 'operators_unreachable', { retryAfter: 2_000 }),
      want: want(false, true, false, 2_000),
    },
    // The SDK has already struck the node, which a strike here would repeat.
    {
      name: 'a 503 the SDK gave up on never strikes',
      err: sdk('unreachable', 'operators_unreachable', { status: 503 }),
      want: want(false, true, false),
    },
    {
      name: 'no route fails over and ends the sweeps',
      err: sdk('no_route', 'no_pinned_operator', { retryAfter: 5_000 }),
      want: want(false, false, false),
    },
    {
      name: 'a size refusal is flagged',
      err: sdk('context_exceeded', 'context_length_exceeded'),
      want: want(false, false, false, 0, true),
    },
    {
      name: "the node's free-quota refusal is terminal",
      err: sdk('funds', 'free_quota_exhausted', { status: 403, retryAfter: 60_000 }),
      want: want(true, false, false),
    },
    {
      name: "the node's opt-in refusal is terminal",
      err: sdk('funds', 'payer_not_opted_in', { status: 403 }),
      want: want(true, false, false),
    },
    // As the old balance check: a cheaper candidate may still fit.
    {
      name: 'the spend cap fails over',
      err: sdk('spend_cap', 'spend_cap_exceeded'),
      want: want(false, false, false),
    },
  ])('$name', ({ err, want: expected }) => {
    expect(classifyDispatchFailure(err, true)).toEqual(expected)
    expect(classifyDispatchFailure(err, false)).toEqual(expected)
  })
})
