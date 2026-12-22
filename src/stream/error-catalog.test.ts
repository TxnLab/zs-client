import { afterEach, describe, expect, it, vi } from 'vitest'
import { type Kind, NodeReply, ProviderError, ZsError } from '@txnlab/zerosignal'
import {
  fromZsError,
  ZsServerError,
  SERVER_ERROR_CATALOG,
  categorizeError,
  payloadFromMessage,
  toErrorPayload,
} from './error-catalog.ts'

describe('SERVER_ERROR_CATALOG', () => {
  it('tags max_output_required as developer-facing', () => {
    expect(SERVER_ERROR_CATALOG.max_output_required.kind).toBe('developer')
    expect(SERVER_ERROR_CATALOG.max_output_required.copy).toContain('[dev]')
  })

  it('tags context_length_exceeded as user-facing', () => {
    expect(SERVER_ERROR_CATALOG.context_length_exceeded.kind).toBe('user')
    expect(SERVER_ERROR_CATALOG.context_length_exceeded.copy).toMatch(/too long/i)
  })

  it('tags no_operator as user-facing', () => {
    expect(SERVER_ERROR_CATALOG.no_operator.kind).toBe('user')
    expect(SERVER_ERROR_CATALOG.no_operator.copy).toMatch(/unavailable/i)
  })

  it('tags unsupported_model as user-facing and shares copy with no_operator (Posture A)', () => {
    expect(SERVER_ERROR_CATALOG.unsupported_model.kind).toBe('user')
    expect(SERVER_ERROR_CATALOG.unsupported_model.copy).toBe(SERVER_ERROR_CATALOG.no_operator.copy)
  })

  it('tags provider_error as user-facing', () => {
    expect(SERVER_ERROR_CATALOG.provider_error.kind).toBe('user')
    expect(SERVER_ERROR_CATALOG.provider_error.copy).toMatch(/try sending/i)
  })

  it('tags upstream_truncated as user-facing', () => {
    expect(SERVER_ERROR_CATALOG.upstream_truncated.kind).toBe('user')
    expect(SERVER_ERROR_CATALOG.upstream_truncated.copy).toMatch(/stopped responding/i)
  })

  it('tags ticket_required as user-facing', () => {
    expect(SERVER_ERROR_CATALOG.ticket_required.kind).toBe('user')
    expect(SERVER_ERROR_CATALOG.ticket_required.copy).toMatch(/ticket/i)
  })

  it('tags admission_tag_invalid as developer-facing', () => {
    expect(SERVER_ERROR_CATALOG.admission_tag_invalid.kind).toBe('developer')
    expect(SERVER_ERROR_CATALOG.admission_tag_invalid.copy).toContain('[dev]')
  })

  it('tags ticket_invalid as user-facing', () => {
    expect(SERVER_ERROR_CATALOG.ticket_invalid.kind).toBe('user')
    expect(SERVER_ERROR_CATALOG.ticket_invalid.copy).toMatch(/expired|already used/i)
  })

  it('tags oracle_unavailable as user-facing', () => {
    expect(SERVER_ERROR_CATALOG.oracle_unavailable.kind).toBe('user')
    expect(SERVER_ERROR_CATALOG.oracle_unavailable.copy).toMatch(/pricing|unavailable/i)
  })

  it('tags payment_verification_failed as user-facing', () => {
    expect(SERVER_ERROR_CATALOG.payment_verification_failed.kind).toBe('user')
    expect(SERVER_ERROR_CATALOG.payment_verification_failed.copy).toMatch(/payment|verified/i)
  })

  it('tags reserve_unreachable as user-facing transport-class copy', () => {
    expect(SERVER_ERROR_CATALOG.reserve_unreachable.kind).toBe('user')
    expect(SERVER_ERROR_CATALOG.reserve_unreachable.copy).toMatch(/reach|connection/i)
  })

  it('tags chat_unauthenticated as user-facing', () => {
    expect(SERVER_ERROR_CATALOG.chat_unauthenticated.kind).toBe('user')
    expect(SERVER_ERROR_CATALOG.chat_unauthenticated.copy).toMatch(/sign/i)
  })

  it('tags algorand_payment_failed as user-facing', () => {
    expect(SERVER_ERROR_CATALOG.algorand_payment_failed.kind).toBe('user')
    expect(SERVER_ERROR_CATALOG.algorand_payment_failed.copy).toMatch(/payment/i)
  })

  it('tags rate_limited as user-facing', () => {
    expect(SERVER_ERROR_CATALOG.rate_limited.kind).toBe('user')
    expect(SERVER_ERROR_CATALOG.rate_limited.copy).toMatch(/too many requests/i)
  })

  it('tags unknown_builtin_tool as user-facing', () => {
    expect(SERVER_ERROR_CATALOG.unknown_builtin_tool.kind).toBe('user')
    expect(SERVER_ERROR_CATALOG.unknown_builtin_tool.copy).toMatch(/try a different model/i)
  })

  it('tags provider_unavailable as user-facing', () => {
    expect(SERVER_ERROR_CATALOG.provider_unavailable.kind).toBe('user')
    expect(SERVER_ERROR_CATALOG.provider_unavailable.copy).toMatch(/unavailable|try again/i)
  })

  it('tags provider_overloaded as user-facing with retry-friendly copy', () => {
    expect(SERVER_ERROR_CATALOG.provider_overloaded.kind).toBe('user')
    expect(SERVER_ERROR_CATALOG.provider_overloaded.copy).toMatch(/busy|try again/i)
    // Distinct copy from the generic provider_error so users can tell an
    // overload (worth retrying) from a model fault.
    expect(SERVER_ERROR_CATALOG.provider_overloaded.copy).not.toBe(
      SERVER_ERROR_CATALOG.provider_error.copy,
    )
  })

  // The node couldn't age-open our seal (we sealed to a recipient its restarted
  // process no longer holds). The SDK re-probes the key before reporting these and
  // the dispatch loop fails over on them, so this copy surfaces only once both
  // are spent — it must stay a plain per-turn retry.
  it.each(['bad_reserve_envelope', 'bad_envelope'])(
    'tags %s as user-facing, retryable, and NOT a composer blocker',
    (code) => {
      expect(SERVER_ERROR_CATALOG[code].kind).toBe('user')
      expect(SERVER_ERROR_CATALOG[code].copy).toMatch(/try again/i)
      // No age/recipient/envelope jargon leaks into user copy.
      expect(SERVER_ERROR_CATALOG[code].copy).not.toMatch(/envelope|recipient|age1|identity/i)
      expect(categorizeError({ kind: 'user', code, copy: SERVER_ERROR_CATALOG[code].copy })).toBe(
        'turn',
      )
    },
  )

  // The other three 429s the node distinguishes from rate_limited. They reach a
  // user only after failover exhausted every candidate, so each must be a plain
  // per-turn error with its own copy — not a composer blocker, and not a
  // fall-through to the raw server message.
  it.each([
    ['no_capacity', /busy/i],
    ['payer_slot_cap', /in flight/i],
    ['reserve_temporarily_banned', /paused/i],
  ])('tags %s as user-facing with its own per-turn copy', (code, copyPattern) => {
    expect(SERVER_ERROR_CATALOG[code as string].kind).toBe('user')
    expect(SERVER_ERROR_CATALOG[code as string].copy).toMatch(copyPattern)
    // Discriminating token alone lets the copy degrade to one bare word. These
    // are the only thing a user sees after failover exhausted the pool, so each
    // has to say what to do next as well as what happened.
    expect(SERVER_ERROR_CATALOG[code as string].copy).toMatch(/try again|wait for/i)
    // Distinct from rate_limited — collapsing all four into one string is the
    // regression that made a busy pool indistinguishable from a throttle.
    expect(SERVER_ERROR_CATALOG[code as string].copy).not.toBe(
      SERVER_ERROR_CATALOG.rate_limited.copy,
    )
    expect(
      categorizeError({
        kind: 'user',
        code: code as string,
        copy: SERVER_ERROR_CATALOG[code as string].copy,
      }),
    ).toBe('turn')
  })

  it('gives each of the four 429 conditions its own copy', () => {
    // Pairwise, not just "each differs from rate_limited": one shared string
    // satisfying all three per-code patterns above passes every case there while
    // reinstating the exact regression — a busy pool reading as a throttle.
    const codes = ['no_capacity', 'payer_slot_cap', 'rate_limited', 'reserve_temporarily_banned']
    const copies = codes.map((c) => SERVER_ERROR_CATALOG[c].copy)
    expect(new Set(copies).size).toBe(codes.length)
  })
})

describe('toErrorPayload', () => {
  it('maps a ZsServerError with a catalog code to the catalog entry', () => {
    const err = new ZsServerError({
      code: 'context_length_exceeded',
      message: 'input too long for current operator',
      status: 400,
    })
    const payload = toErrorPayload(err)
    expect(payload.kind).toBe('user')
    expect(payload.copy).toBe(SERVER_ERROR_CATALOG.context_length_exceeded.copy)
    expect(payload.code).toBe('context_length_exceeded')
  })

  it('maps max_output_required to the developer catalog entry', () => {
    const err = new ZsServerError({
      code: 'max_output_required',
      message: 'request lacks max_output_tokens',
      status: 400,
    })
    const payload = toErrorPayload(err)
    expect(payload.kind).toBe('developer')
    expect(payload.copy).toContain('[dev]')
    expect(payload.code).toBe('max_output_required')
  })

  it('maps no_operator to the user catalog entry', () => {
    const err = new ZsServerError({
      code: 'no_operator',
      message: 'no operator advertises this model',
      status: 503,
    })
    const payload = toErrorPayload(err)
    expect(payload.kind).toBe('user')
    expect(payload.copy).toMatch(/unavailable/i)
    expect(payload.code).toBe('no_operator')
  })

  it('routes a 402 admission-family code through the catalog by code, not status', () => {
    const err = new ZsServerError({
      code: 'ticket_invalid',
      message: 'ticket expired or already consumed',
      status: 402,
    })
    const payload = toErrorPayload(err)
    expect(payload.kind).toBe('user')
    expect(payload.copy).toBe(SERVER_ERROR_CATALOG.ticket_invalid.copy)
    expect(payload.code).toBe('ticket_invalid')
  })

  it('falls through to the default branch when the server code is not in the catalog', () => {
    const err = new ZsServerError({
      code: 'something_brand_new',
      message: 'novel failure mode',
      status: 418,
    })
    const payload = toErrorPayload(err)
    expect(payload.kind).toBe('user')
    expect(payload.copy).toBe('An error occurred: novel failure mode')
    expect(payload.code).toBe('something_brand_new')
  })

  it('treats a code-less ZsServerError as the default branch', () => {
    const err = new ZsServerError({ code: null, message: 'mystery' })
    const payload = toErrorPayload(err)
    expect(payload.copy).toBe('An error occurred: mystery')
    expect(payload.code).toBeUndefined()
  })

  it('maps operator_unsealed_response to the user catalog entry', () => {
    const err = new ZsServerError({
      code: 'operator_unsealed_response',
      message: 'operator returned unsealed response',
      status: 502,
    })
    const payload = toErrorPayload(err)
    expect(payload).toEqual({
      kind: 'user',
      copy: SERVER_ERROR_CATALOG.operator_unsealed_response.copy,
      code: 'operator_unsealed_response',
    })
  })

  // Both end a paid turn whose reply is gone, so the copy must not read as free.
  // Only the first came through a relay: the SDK never passes ticket_used on
  // from a relayed turn.
  it.each([
    ['unverified_response', true],
    ['ticket_used', false],
  ])('%s says the lost reply may be charged', (code, relayed) => {
    const err = fromZsError(new ZsError({ kind: 'interrupted', code, message: 'raw text' }))
    const payload = toErrorPayload(err)
    expect(payload).toMatchObject({ kind: 'user', code })
    expect(payload.copy).toMatch(/may be charged/)
    expect(/relay/.test(payload.copy)).toBe(relayed)
    expect(payload.copy).not.toMatch(/raw text/)
    expect(categorizeError(payload)).toBe('turn')
  })

  it('maps unsupported_model to the user catalog entry', () => {
    const err = new ZsServerError({
      code: 'unsupported_model',
      message: 'model id has no advertising operator',
    })
    const payload = toErrorPayload(err)
    expect(payload).toEqual({
      kind: 'user',
      copy: SERVER_ERROR_CATALOG.unsupported_model.copy,
      code: 'unsupported_model',
    })
  })

  it('maps provider_error (in-stream upstream 5xx) to the user catalog entry', () => {
    const err = new ZsServerError({
      code: 'provider_error',
      message: 'upstream 500: bad gateway from openai',
    })
    const payload = toErrorPayload(err)
    expect(payload).toEqual({
      kind: 'user',
      copy: SERVER_ERROR_CATALOG.provider_error.copy,
      code: 'provider_error',
    })
  })

  it('maps upstream_truncated to the user catalog entry', () => {
    const err = new ZsServerError({
      code: 'upstream_truncated',
      message: 'upstream stream ended without terminal frame',
    })
    const payload = toErrorPayload(err)
    expect(payload).toEqual({
      kind: 'user',
      copy: SERVER_ERROR_CATALOG.upstream_truncated.copy,
      code: 'upstream_truncated',
    })
  })

  it('maps operator_inconsistent_response to the user catalog entry', () => {
    const err = new ZsServerError({
      code: 'operator_inconsistent_response',
      message: 'operator response failed consistency checks',
      status: 502,
    })
    const payload = toErrorPayload(err)
    expect(payload).toEqual({
      kind: 'user',
      copy: SERVER_ERROR_CATALOG.operator_inconsistent_response.copy,
      code: 'operator_inconsistent_response',
    })
  })

  it('maps rate_limited (ZsServerError) to the user catalog entry', () => {
    const err = new ZsServerError({
      code: 'rate_limited',
      message: 'rate limit exceeded',
      status: 429,
    })
    const payload = toErrorPayload(err)
    expect(payload).toEqual({
      kind: 'user',
      copy: SERVER_ERROR_CATALOG.rate_limited.copy,
      code: 'rate_limited',
    })
  })

  it('maps unknown_builtin_tool (ZsServerError) to the user catalog entry', () => {
    const err = new ZsServerError({
      code: 'unknown_builtin_tool',
      message: 'operator does not advertise requested builtin tool',
      status: 400,
    })
    const payload = toErrorPayload(err)
    expect(payload).toEqual({
      kind: 'user',
      copy: SERVER_ERROR_CATALOG.unknown_builtin_tool.copy,
      code: 'unknown_builtin_tool',
    })
  })

  it('maps provider_overloaded to the user catalog entry (not the default branch)', () => {
    const err = new ZsServerError({
      code: 'provider_overloaded',
      message: 'upstream 429: service overloaded',
      status: 503,
    })
    const payload = toErrorPayload(err)
    expect(payload).toEqual({
      kind: 'user',
      copy: SERVER_ERROR_CATALOG.provider_overloaded.copy,
      code: 'provider_overloaded',
    })
  })

  it('maps provider_unavailable to the user catalog entry (not the default branch)', () => {
    const err = new ZsServerError({
      code: 'provider_unavailable',
      message: 'operator backend unreachable',
      status: 503,
    })
    const payload = toErrorPayload(err)
    expect(payload).toEqual({
      kind: 'user',
      copy: SERVER_ERROR_CATALOG.provider_unavailable.copy,
      code: 'provider_unavailable',
    })
  })

  it('wraps a generic Error into the default branch', () => {
    const payload = toErrorPayload(new Error('boom'))
    expect(payload.kind).toBe('user')
    expect(payload.copy).toBe('An error occurred: boom')
  })

  it('coerces a non-Error value to the default branch', () => {
    const payload = toErrorPayload('plain string error')
    expect(payload.kind).toBe('user')
    expect(payload.copy).toBe('An error occurred: plain string error')
  })
})

describe('payloadFromMessage', () => {
  it('defaults to user kind', () => {
    expect(payloadFromMessage('hello')).toEqual({
      kind: 'user',
      copy: 'hello',
    })
  })

  it('respects an explicit developer kind', () => {
    expect(payloadFromMessage('internal', 'developer')).toEqual({
      kind: 'developer',
      copy: 'internal',
    })
  })
})

describe('retryAfter plumbing', () => {
  it('converts ZsServerError.retryAfterMs into ErrorPayload.retryAfterAt (absolute timestamp)', () => {
    const before = Date.now()
    const payload = toErrorPayload(
      new ZsServerError({
        code: 'rate_limited',
        message: 'busy',
        retryAfterMs: 5_000,
      }),
    )
    const after = Date.now()
    expect(payload.code).toBe('rate_limited')
    expect(payload.retryAfterAt).toBeTypeOf('number')
    // Bound the conversion so this stays robust to clock skew without
    // relying on exact equality.
    expect(payload.retryAfterAt!).toBeGreaterThanOrEqual(before + 5_000)
    expect(payload.retryAfterAt!).toBeLessThanOrEqual(after + 5_000)
  })

  it('gives a node’s payer_not_opted_in refusal its catalog copy', () => {
    const payload = toErrorPayload(
      fromZsError(
        new ZsError({
          kind: 'funds',
          code: 'payer_not_opted_in',
          message: 'payer has no prepaid-pool opt-in in the escrow app; deposit before reserving',
        }),
      ),
    )
    expect(payload.code).toBe('payer_not_opted_in')
    expect(payload.copy).toBe(
      'Your network deposit isn’t in place yet, so no operator would take this message. Try again in a moment.',
    )
  })

  it('omits retryAfterAt when retryAfterMs is not set', () => {
    const payload = toErrorPayload(new ZsServerError({ code: 'rate_limited', message: 'busy' }))
    expect(payload.retryAfterAt).toBeUndefined()
  })

  // The free-quota 403's Retry-After is the allowance's reset, which the
  // composer card counts down; without it the card says only "when your
  // allowance resets". It reaches here on the SDK's error.
  it('carries a node refusal’s Retry-After through the SDK’s error', () => {
    const before = Date.now()
    const payload = toErrorPayload(
      fromZsError(
        new ZsError({
          kind: 'funds',
          code: 'free_quota_exhausted',
          message: 'daily free-request limit reached (20 per 24 hours); it resets in 21h 10m.',
          retryAfter: 76_172_000,
        }),
      ),
    )
    const after = Date.now()
    expect(payload.code).toBe('free_quota_exhausted')
    // Catalog copy still wins — this adds the reset, it doesn't bypass routing.
    expect(payload.copy).toBe(SERVER_ERROR_CATALOG.free_quota_exhausted.copy)
    expect(payload.retryAfterAt!).toBeGreaterThanOrEqual(before + 76_172_000)
    expect(payload.retryAfterAt!).toBeLessThanOrEqual(after + 76_172_000)
  })

  it('omits retryAfterAt when the SDK’s error names no wait', () => {
    const payload = toErrorPayload(
      fromZsError(
        new ZsError({
          kind: 'funds',
          code: 'free_quota_exhausted',
          message: 'nope',
        }),
      ),
    )
    expect(payload.code).toBe('free_quota_exhausted')
    expect(payload.retryAfterAt).toBeUndefined()
  })

  it('threads retryAfterMs even on the default branch (unknown code)', () => {
    const payload = toErrorPayload(
      new ZsServerError({
        code: 'unknown_code',
        message: 'unmapped',
        retryAfterMs: 3_000,
      }),
    )
    expect(payload.retryAfterAt).toBeTypeOf('number')
  })
})

describe('categorizeError', () => {
  it('routes chat_unauthenticated to the blocker bucket', () => {
    const payload = toErrorPayload(
      new ZsServerError({ code: 'chat_unauthenticated', message: 'no sess' }),
    )
    expect(categorizeError(payload)).toBe('blocker')
  })

  it('routes context_length_exceeded to the blocker bucket', () => {
    const payload = toErrorPayload(
      new ZsServerError({
        code: 'context_length_exceeded',
        message: 'too long',
      }),
    )
    expect(categorizeError(payload)).toBe('blocker')
  })

  it('routes image_generation_requires_funds to the blocker bucket (add-funds card)', () => {
    const payload = toErrorPayload(
      new ZsServerError({
        code: 'image_generation_requires_funds',
        message: 'Image generation requires funds.',
      }),
    )
    expect(payload.kind).toBe('user')
    expect(payload.code).toBe('image_generation_requires_funds')
    expect(categorizeError(payload)).toBe('blocker')
  })

  it('routes free_quota_exhausted to the blocker bucket with friendly copy', () => {
    const payload = toErrorPayload(
      new ZsServerError({
        code: 'free_quota_exhausted',
        // What the node actually sends — operator-facing phrasing the user
        // should never see, which is the point of the catalog entry.
        message:
          'daily free-request limit reached (20 per 24 hours); it resets in 20h 24m. This limit is protocol-wide, so other operators will refuse too — switch to a paid model to continue.',
        status: 403,
      }),
    )
    expect(payload.kind).toBe('user')
    expect(payload.code).toBe('free_quota_exhausted')
    expect(categorizeError(payload)).toBe('blocker')
    // Canonical copy replaces the wire message.
    expect(payload.copy).toContain('free messages')
    expect(payload.copy).not.toContain('protocol-wide')
    // Deliberately count-free: the cap lives in the contract, so hardcoding it
    // here would drift the moment the constant moves.
    expect(payload.copy).not.toMatch(/\d+ per/)
  })

  it('routes any developer-kind payload to the dev bucket regardless of code', () => {
    const devByCatalog = toErrorPayload(
      new ZsServerError({
        code: 'max_output_required',
        message: 'missing',
      }),
    )
    expect(categorizeError(devByCatalog)).toBe('dev')
    expect(categorizeError(payloadFromMessage('any', 'developer'))).toBe('dev')
  })

  it('routes the recoverable per-turn codes to the turn bucket', () => {
    const codes = [
      'provider_error',
      'provider_overloaded',
      'upstream_truncated',
      'reserve_unreachable',
      'rate_limited',
      'ticket_required',
      'ticket_invalid',
      'algorand_payment_failed',
      'payment_verification_failed',
      'operator_unsealed_response',
      'operator_inconsistent_response',
      'unknown_builtin_tool',
      'no_operator',
      'provider_unavailable',
    ] as const
    for (const code of codes) {
      const payload = toErrorPayload(new ZsServerError({ code, message: `sim ${code}` }))
      expect(categorizeError(payload), `expected ${code} → turn`).toBe('turn')
    }
  })

  it('routes a default-branch payload (no code) to the turn bucket', () => {
    expect(categorizeError(payloadFromMessage('boom'))).toBe('turn')
  })
})

// The connectors attested-only refusal carries its copy on the error, since it
// lives with the rule that raises it (connectors/guardrails.ts).
describe.each(['connector_attested_required', 'connector_attestation_pending'])(
  'toErrorPayload — %s',
  (code) => {
    afterEach(() => vi.unstubAllEnvs())
    const refusal = () =>
      new ZsServerError({
        code,
        message: 'Start a new conversation.',
      })

    it('shows the refusal’s own copy', () => {
      vi.stubEnv('VITE_ZS_CONNECTORS', '1')
      expect(toErrorPayload(refusal())).toEqual({
        kind: 'user',
        code,
        copy: 'Start a new conversation.',
      })
    })

    // Only builds with connectors know the code; elsewhere it is an unknown one.
    it('is an ordinary unknown code without the build flag', () => {
      vi.stubEnv('VITE_ZS_CONNECTORS', '')
      expect(toErrorPayload(refusal()).copy).toBe('An error occurred: Start a new conversation.')
    })
  },
)

describe('fromZsError', () => {
  const zs = (kind: Kind, code: string, init: { cause?: unknown; retryAfter?: number } = {}) =>
    new ZsError({ kind, code, message: `sdk: ${code}`, ...init })

  // Each lands on the catalog entry the old path raised for the same condition.
  it.each<[Kind, string, string]>([
    ['spend_cap', 'spend_cap_exceeded', 'insufficient_balance'],
    ['funds', 'wallet_unfunded', 'insufficient_balance'],
    ['internal', 'wallet_open', 'algorand_payment_failed'],
    ['operator_fault', 'ticket_price_rejected', 'ticket_price_exceeded'],
    ['busy', 'operators_busy', 'no_capacity'],
    ['unreachable', 'operators_unreachable', 'reserve_unreachable'],
    ['interrupted', 'upstream_unreachable', 'reserve_unreachable'],
    ['interrupted', 'read_upstream', 'stream_interrupted'],
    ['no_route', 'no_pinned_operator', 'no_operator'],
    ['no_route', 'no_tee_capacity', 'no_operator'],
    ['no_route', 'no_ephemeral_capacity', 'forward_secrecy_unavailable'],
    ['operator_fault', 'operator_ticket_reuse', 'operator_inconsistent_response'],
  ])('%s %s reads as %s', (kind, code, want) => {
    const err = fromZsError(zs(kind, code))
    expect(err.code).toBe(want)
    expect(toErrorPayload(err)).toMatchObject({ ...SERVER_ERROR_CATALOG[want], code: want })
  })

  it('keeps a low balance on the composer card', () => {
    const payload = toErrorPayload(fromZsError(zs('spend_cap', 'spend_cap_exceeded')))
    expect(categorizeError(payload)).toBe('blocker')
  })

  it('puts no live seal key on the composer card, in plain words', () => {
    const payload = toErrorPayload(fromZsError(zs('no_route', 'no_ephemeral_capacity')))
    expect(payload.code).toBe('forward_secrecy_unavailable')
    expect(payload.copy).toContain('encryption key')
    expect(payload.copy).not.toContain('ephemeral')
    // Retrying the same operator can't help, so it is a sticky composer banner.
    expect(categorizeError(payload)).toBe('blocker')
  })

  it("passes a node's own code through, with its reply's status", () => {
    const err = fromZsError(
      zs('funds', 'free_quota_exhausted', { cause: new NodeReply(403), retryAfter: 60_000 }),
    )
    expect(err.code).toBe('free_quota_exhausted')
    expect(err.status).toBe(403)
    expect(err.retryAfterMs).toBe(60_000)
  })

  it("names a provider failure by the node's code, with its message", () => {
    const cause = new ProviderError('provider_overloaded', 'upstream 503')
    const err = fromZsError(zs('upstream', 'upstream_error', { cause }))
    expect(err.code).toBe('provider_overloaded')
    expect(err.message).toBe('upstream 503')
  })

  // A single-body reply's own error carries the reply's status on the provider
  // error; a stream frame's carries 0, which is no status at all.
  it.each([
    [422, 422],
    [0, undefined],
  ])('takes a provider failure’s status %i as %s', (status, want) => {
    const cause = new ProviderError('bad_seed', 'x')
    cause.status = status
    expect(fromZsError(zs('upstream', 'upstream_error', { cause })).status).toBe(want)
  })

  it('leaves a provider failure without a code uncoded', () => {
    const err = fromZsError(zs('upstream', 'upstream_error', { cause: new ProviderError('', '') }))
    expect(err.code).toBeNull()
    expect(err.message).toBe('sdk: upstream_error')
  })

  it('keeps the SDK error for the failover verdict', () => {
    const src = zs('busy', 'operators_busy')
    const err = fromZsError(src)
    expect(err.zs).toBe(src)
    expect(err.cause).toBe(src)
  })
})
