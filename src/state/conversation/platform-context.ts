// Product-context sections for the composed system message:
//
//   - `<zerosignal_platform>` — a static layer describing the platform and how
//     to redirect capability mismatches. Byte-identical for every ZeroSignal
//     request (so it sits at the prefix head for operator-side prefix-cache
//     sharing) and unconditional on the chat path.
//   - `<active_model>` — a per-send layer rendered from the operator-catalog
//     data the client already holds for the resolved `(operator, model)` pair.
//     Environment framing, never identity assertion; the word "declared" is
//     load-bearing (capabilities are the operator's probe response, not ground
//     truth). Deterministic field order + formatting so the section is
//     byte-stable within a conversation while the model + declared data are
//     unchanged.
//
// Both are excluded from the compaction summariser input (it never passes them
// to `buildConversationContextSystem`) so static product context is not
// re-billed per compaction. On MainNet the user pays input tokens every turn,
// so both sections are kept deliberately lean.

import { deriveFunctionalCapabilities } from '../../stream/operator-details.ts'
import type { ActiveOperatorBinding } from '../../operators/active-binding.ts'

// The static platform layer. Plain descriptive voice — no marketing copy; every
// sentence is billed to the user each turn. This BASE variant does NOT mention
// retrievable documentation — it's the one sent when the `zerosignal_docs` tool
// is not offered on the turn (toggle off, or a non-tool model). The
// capability-redirect guidance turns a bare "I can't do that" into a pointer to
// the picker / Auto mode.
export const ZEROSIGNAL_PLATFORM_SECTION =
  '<zerosignal_platform>\n' +
  'ZeroSignal is a privacy-first chat platform for large language models. ' +
  'Sign-in is by passkey only — no email, no password, and no personal ' +
  'information collected at signup; keys derived from that passkey encrypt ' +
  "the user's data on their own device. Users pay only for what they use, " +
  'with no subscription. Prices are shown in plain US dollars, and each ' +
  'request is settled in USDC (a US-dollar stablecoin) on the Algorand ' +
  'blockchain — that payment is the only thing ever recorded on-chain. ' +
  'Prompts and conversations are never written to the blockchain and never ' +
  "stored on ZeroSignal servers; they live encrypted on the user's own " +
  'device and are sent only to the independent operator serving a given ' +
  'request. Any capabilities reported for a model are those its operator ' +
  'declares.\n' +
  '\n' +
  "If the user asks for something outside the active model's declared " +
  'capabilities — for example generating an image on a text-only model, or ' +
  'reading an image on a model without vision — do not simply refuse. Explain ' +
  'that ZeroSignal offers other models and modalities, selectable through the ' +
  'model picker or Auto mode, and point them toward one suited to the request.\n' +
  '</zerosignal_platform>'

// The pointer sentence added when the `zerosignal_docs` tool IS offered this
// turn — one extra paragraph before the closing tag. Kept as its own paragraph
// so the base variant's bytes are untouched (prefix-cache stability) and the two
// variants differ by exactly this block.
const DOCS_POINTER_PARAGRAPH =
  'For questions about ZeroSignal itself — funding, passkeys, recovery, ' +
  'pricing, models and operators, privacy, the proxy, running a node — call ' +
  'the zerosignal_docs tool to retrieve the relevant documentation and answer ' +
  'from it rather than guessing.'

// Docs-aware variant: the base layer plus the retrieval pointer. Derived from
// the base constant so the two stay in lockstep and the base bytes never drift.
// Byte-stable (computed once at module load).
export const ZEROSIGNAL_PLATFORM_SECTION_WITH_DOCS = ZEROSIGNAL_PLATFORM_SECTION.replace(
  '\n</zerosignal_platform>',
  `\n\n${DOCS_POINTER_PARAGRAPH}\n</zerosignal_platform>`,
)

// Group a non-negative integer with comma thousands separators, deterministically
// (no locale/ICU dependency — `toLocaleString` is locale-sensitive and would
// break the byte-stability the section relies on).
function groupThousands(n: number): string {
  const s = Math.trunc(n).toString()
  return s.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

// Format a USD-per-1M-token rate with at least two decimals, trimming any
// trailing zeros beyond the second so sub-cent rates keep their precision.
// Deterministic for a given number.
function formatUsdPer1m(n: number): string {
  let s = n.toFixed(6).replace(/0+$/, '').replace(/\.$/, '')
  const dot = s.indexOf('.')
  const decimals = dot === -1 ? 0 : s.length - dot - 1
  if (decimals === 0) s += '.00'
  else if (decimals === 1) s += '0'
  return s
}

/**
 * Render the `<active_model>` section from the resolved binding, or `null` when
 * there is no usable declared model info (the caller then omits the section).
 * Reads only data the client already holds on the binding — no fetch. Fields
 * with no declared data are dropped, keeping the section honest and lean.
 */
export function renderActiveModelSection(binding: ActiveOperatorBinding): string | null {
  const info = binding.modelInfo
  if (!info) return null

  const lines: string[] = [
    'This interface reports the active model as `' +
      binding.modelId +
      '`, declared by its operator with the following capabilities:',
  ]

  const input = (binding.inputModalities ?? []).filter((m) => typeof m === 'string' && m.length > 0)
  if (input.length > 0) lines.push(`- Input: ${input.join(', ')}`)

  const output = (binding.outputModalities ?? []).filter(
    (m) => typeof m === 'string' && m.length > 0,
  )
  if (output.length > 0) lines.push(`- Output: ${output.join(', ')}`)

  if (typeof binding.contextWindow === 'number' && binding.contextWindow > 0) {
    lines.push(`- Context window: ${groupThousands(binding.contextWindow)} tokens`)
  }
  if (typeof binding.maxOutputTokens === 'number' && binding.maxOutputTokens > 0) {
    lines.push(`- Max output: ${groupThousands(binding.maxOutputTokens)} tokens`)
  }

  // Functional capabilities only — the shared `deriveFunctionalCapabilities`
  // never returns content-classification tags (nsfw/uncensored/…), so those
  // can't reach the wire. Lowercased for the prose line.
  const caps = deriveFunctionalCapabilities(info).map((c) => c.label.toLowerCase())
  if (caps.length > 0) lines.push(`- Capabilities: ${caps.join(', ')}`)

  const inRate = info.inputUsdPer1m
  const outRate = info.outputUsdPer1m
  if (typeof inRate === 'number' && typeof outRate === 'number') {
    lines.push(
      `- Declared price: $${formatUsdPer1m(inRate)} per 1M input tokens, ` +
        `$${formatUsdPer1m(outRate)} per 1M output tokens`,
    )
  }

  return `<active_model>\n${lines.join('\n')}\n</active_model>`
}
