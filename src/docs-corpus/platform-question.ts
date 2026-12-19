// Heuristic detection of "is the user asking about ZeroSignal itself?" — the
// trigger for tier-3 docs injection on non-tool models.
//
// Tool-capable models pull docs via the `zerosignal_docs` tool; non-tool models
// can't, so when this predicate fires the send path retrieves the top chunks and
// injects them into that one turn. A false negative re-exposes the observed
// confident-wrong platform answer (worse than a bare refusal), while a false
// positive costs only one turn's chunk tokens and a mildly distracted model — so
// the predicate is conjunction-based to hold precision but biased modestly toward
// recall, following the heuristic-first lesson of the router (heuristics read
// syntax, which is where the "asking about the platform" speech act lives).
//
// Pure and synchronous by design: it runs on every outgoing non-tool turn to
// decide whether to pull the (lazy) retrieval machinery at all, so it must stay
// cheap and side-effect-free.

// The product name in any spacing/casing. A bare mention is dispositive — nothing
// else names ZeroSignal — and it wins even over the out-of-domain veto below (a
// "does zerosignal expose an API in python" question is still about the product).
const PRODUCT_NAME = /\bzero[\s-]?signal\b/i

// Out-of-domain context that disambiguates the shared vocabulary away from the
// platform. "operator", "account", "node", "wallet" etc. are ZeroSignal concepts
// but also live in programming, math, and fiction — these cues veto the
// domain-term path (checked AFTER the product name, so an explicit ZeroSignal
// mention is never vetoed). Kills the spec's adversarial negatives: "the modulo
// operator in python", "a story about an account manager".
const OUT_OF_DOMAIN =
  /\b(python|javascript|typescript|golang|rust|sql|regex|regexp|code|coding|program|programming|syntax|compiler|runtime|modulo|modulus|bitwise|boolean|arithmetic|ternary|variable|function|array|matrix|equation|story|stories|poem|poetry|novel|fiction|fictional|character|screenplay|essay)\b/

// First-person possessive over a platform concept — "my passkey", "my balance".
// Clearly about the user's own ZeroSignal state, so it fires without needing a
// question shape (covers imperatives like "fund my account").
const FIRST_PERSON_DOMAIN =
  /\bmy\s+(passkey|passkeys|account|balance|wallet|funds?|deposits?|subscription|credential|credentials)\b/

// Domain vocabulary. Deliberately broad (recall bias); the out-of-domain veto and
// the deixis/question-shape requirement below keep precision.
const DOMAIN_TERM =
  /\b(passkey|passkeys|recover|recovery|sign[\s-]?in|log[\s-]?in|login|account|fund|funds|funding|deposit|deposits|withdraw|withdrawal|balance|price|prices|pricing|cost|costs|pay|payment|payments|subscription|operator|operators|node|nodes|proxy|privacy|private|wallet|credential|credentials|usdc|algorand|on[\s-]?chain|blockchain)\b/

// Deixis pointing at the app itself — "this platform", "this app".
const APP_DEIXIS = /\bthis\s+(app|application|site|website|platform|service|product)\b/

// Interrogative shape: a leading question word or a trailing question mark.
const QUESTION_SHAPE =
  /(\?\s*$)|^\s*(how|what|why|where|when|which|who|can|could|does|do|is|are|will|would|should)\b/

/** Which rule fired, for dev-visible false-positive-rate observability (the
 *  deferred domain-term-tiering decision needs to know *why* a prompt triggered).
 *  `domain-question` is the broadest, most false-positive-prone path. */
export type PlatformQuestionRule =
  | 'product-name'
  | 'app-deixis'
  | 'first-person'
  | 'domain-question'

/**
 * Classify whether a prompt reads as a question about ZeroSignal itself
 * (accounts, passkeys, recovery, funding/payments, pricing, privacy,
 * operators/nodes, the proxy…), returning WHICH rule fired or `null` for a
 * general chat turn.
 *
 * Pure over the raw prompt text. See the module header for the precision/recall
 * tradeoff and the ordering rationale. This heuristic is deliberately permissive:
 * it commits nothing (it only makes docs available for one turn), so the model —
 * given the conditional injected framing — is the final arbiter of whether the
 * question is actually about ZeroSignal.
 */
export function classifyPlatformQuestion(prompt: string): PlatformQuestionRule | null {
  const t = prompt.toLowerCase()
  // Product name alone is dispositive and wins even over the out-of-domain veto.
  if (PRODUCT_NAME.test(t)) return 'product-name'
  // Otherwise a domain cue in an out-of-domain context is not about the platform.
  if (OUT_OF_DOMAIN.test(t)) return null
  // Deixis at the app itself ("this platform/app/…") is sufficient on its own.
  if (APP_DEIXIS.test(t)) return 'app-deixis'
  // First-person over a platform concept ("my passkey/balance") — sufficient too,
  // covering imperatives that carry no question shape ("fund my account").
  if (FIRST_PERSON_DOMAIN.test(t)) return 'first-person'
  // Anything else needs both a domain term and an interrogative shape.
  if (DOMAIN_TERM.test(t) && QUESTION_SHAPE.test(t)) return 'domain-question'
  return null
}

/** Boolean convenience over {@link classifyPlatformQuestion}. */
export function isPlatformQuestion(prompt: string): boolean {
  return classifyPlatformQuestion(prompt) !== null
}
