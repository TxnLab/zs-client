import { describe, expect, it } from 'vitest'

import { DEFAULT_MAX_OUTPUT_TOKENS, deriveMaxOutputTokens } from './config'

// Three-branch coverage for the binding's `maxOutputTokens` derivation. The same
// helper is read by the composer-side gate (chat-view), the pipeline's
// wire `max_output_tokens` (getStreamEndpointConfig), and the auto-
// compaction pre-check (listeners.ts) — keeping the three surfaces in
// sync by construction.
describe('deriveMaxOutputTokens', () => {
  describe('probe declared max_output_tokens (steady state)', () => {
    it('uses the declared value unchanged when both fields are declared', () => {
      expect(deriveMaxOutputTokens(128_000, 4096)).toBe(4096)
      expect(deriveMaxOutputTokens(32_000, 2048)).toBe(2048)
    })

    it('uses the declared value unchanged even on a small window', () => {
      // Operator declared a tight pair — we trust the probe over the
      // proportionate formula.
      expect(deriveMaxOutputTokens(2048, 512)).toBe(512)
    })

    it('uses the declared value when contextWindow is missing', () => {
      expect(deriveMaxOutputTokens(null, 1024)).toBe(1024)
      expect(deriveMaxOutputTokens(undefined, 1024)).toBe(1024)
    })
  })

  describe('probe declared contextWindow only (proportionate fallback)', () => {
    it('derives proportionately on a small-window operator (the gemma-4-26b regression)', () => {
      // 2048 / 4 = 512 — well below the window, so `0 + 512 < 2048`
      // holds at zero messages and the composer is no longer hard-blocked.
      expect(deriveMaxOutputTokens(2048, null)).toBe(512)
    })

    it('clamps below DEFAULT_MAX_OUTPUT_TOKENS on a generously-sized window', () => {
      // 262_144 / 4 = 65_536, clamped to DEFAULT (32_768).
      expect(deriveMaxOutputTokens(262_144, null)).toBe(DEFAULT_MAX_OUTPUT_TOKENS)
    })

    it('leaves ctx/4 unclamped when it lands under the ceiling', () => {
      // 128_000 / 4 = 32_000, just under the 32_768 ceiling → unclamped. This
      // is the row that used to derive 4096 and starve a long answer.
      expect(deriveMaxOutputTokens(128_000, null)).toBe(32_000)
    })

    it('clamps up to the 256 floor on a degenerate window', () => {
      // The admission layer rejects `max_output_tokens <= 0`, so a 256-token
      // window still produces a positive reservation.
      expect(deriveMaxOutputTokens(256, null)).toBe(256)
      expect(deriveMaxOutputTokens(32, null)).toBe(256)
      // Just above the floor's reach, so a drift in either direction shows up:
      // 1028/4 = 257, the smallest window whose slice clears 256.
      expect(deriveMaxOutputTokens(1028, null)).toBe(257)
    })

    it('floors the division', () => {
      // 2049 / 4 = 512.25 → 512
      expect(deriveMaxOutputTokens(2049, null)).toBe(512)
    })

    it('divides the window by 4', () => {
      expect(deriveMaxOutputTokens(4000, null)).toBe(1000)
    })
  })

  describe('probe declared neither (gate suppressed; pipeline fallback)', () => {
    it('falls back to DEFAULT_MAX_OUTPUT_TOKENS when both are null/undefined', () => {
      // The composer-side gate suppresses entirely when contextWindow is
      // null, so this branch only matters for the wire `max_tokens`
      // field — same behavior as before this change.
      expect(deriveMaxOutputTokens(null, null)).toBe(DEFAULT_MAX_OUTPUT_TOKENS)
      expect(deriveMaxOutputTokens(undefined, undefined)).toBe(DEFAULT_MAX_OUTPUT_TOKENS)
      expect(deriveMaxOutputTokens(null, undefined)).toBe(DEFAULT_MAX_OUTPUT_TOKENS)
    })
  })

  describe('defensive: malformed inputs', () => {
    it('ignores zero / negative / non-finite values on either field', () => {
      // Zero or negative is not a real probe assertion; treat as absent.
      expect(deriveMaxOutputTokens(2048, 0)).toBe(512)
      expect(deriveMaxOutputTokens(2048, -1)).toBe(512)
      expect(deriveMaxOutputTokens(0, null)).toBe(DEFAULT_MAX_OUTPUT_TOKENS)
      expect(deriveMaxOutputTokens(Number.NaN, null)).toBe(DEFAULT_MAX_OUTPUT_TOKENS)
      expect(deriveMaxOutputTokens(Number.POSITIVE_INFINITY, null)).toBe(DEFAULT_MAX_OUTPUT_TOKENS)
    })

    it('never returns a non-finite declared cap', () => {
      // Proto's deriveMaxOutput returns a positive declared value verbatim,
      // Infinity included; only this wrapper stands between a malformed probe
      // and an unbounded escrow.
      expect(deriveMaxOutputTokens(2048, Number.POSITIVE_INFINITY)).toBe(512)
      expect(deriveMaxOutputTokens(null, Number.POSITIVE_INFINITY)).toBe(DEFAULT_MAX_OUTPUT_TOKENS)
    })
  })

  // The `default_ceiling_*` derive cases in proto/testdata/selection_vectors.json,
  // through this wrapper: the arithmetic is proto's and vectored there, so what
  // these pin is that the client passes the shared ceiling.
  describe('parity with the shared selection vectors (default_ceiling_* rows)', () => {
    it('matches the golden derive cases at the shared ceiling', () => {
      expect(DEFAULT_MAX_OUTPUT_TOKENS).toBe(32_768) // default_ceiling_flat
      expect(deriveMaxOutputTokens(null, null)).toBe(32_768) // default_ceiling_flat
      expect(deriveMaxOutputTokens(2048, null)).toBe(512) // default_ceiling_small_window
      expect(deriveMaxOutputTokens(32_768, null)).toBe(8192) // default_ceiling_mid_window
      expect(deriveMaxOutputTokens(262_144, null)).toBe(32_768) // default_ceiling_large_window
      expect(deriveMaxOutputTokens(262_144, 65_536)).toBe(65_536) // default_ceiling_declared_wins
    })

    it('a huge window still clamps to the shared ceiling', () => {
      // The glm-5.2 shape (~1M window) that the reasoning raise was added for.
      // It now gets the full 32_768 without anyone asking for it.
      expect(deriveMaxOutputTokens(1_000_000, null)).toBe(32_768)
    })

    it('a reasoning-capability flag cannot change the result, even if one is reintroduced', () => {
      // The reasoning raise is gone, and its removal only means something if the
      // flag cannot come back and raise the ceiling on ONE call site while the
      // others omit it — the bug class that made the composer gate and the wire
      // max_tokens disagree about the same turn.
      //
      // Calling through a widened type is the point: a plain value assertion
      // can't see the regression (a re-added optional flag defaults to "off",
      // so every other row keeps passing), and neither can `Function.length`
      // (it stops counting at the first defaulted parameter, so `(a, b, opts =
      // {})` still reports 2). Passing the flag and demanding the SAME answer
      // is what actually forbids the raise.
      const derive = deriveMaxOutputTokens as (
        contextWindow: number | null | undefined,
        declared: number | null | undefined,
        opts?: { reasoningCapable?: boolean },
      ) => number

      for (const window of [32_768, 128_000, 262_144, 1_000_000]) {
        expect(derive(window, null, { reasoningCapable: true })).toBe(derive(window, null))
      }
    })
  })
})
