import { describe, expect, it } from 'vitest'

import { classifyPlatformQuestion, isPlatformQuestion } from './platform-question.ts'

// Fixture-driven, per the heuristic-router.test.ts convention: positives that
// must fire, plain negatives that must not, and adversarial negatives that share
// ZeroSignal vocabulary but belong to another domain (the precision guardrails).
// The predicate is biased modestly toward recall — a false negative re-exposes
// the confident-wrong platform answer this slice fixes — so the positive set is
// the load-bearing one.

// Prompts that MUST trigger injection.
const POSITIVES = [
  // Product name alone is dispositive (any spacing/casing).
  'tell me about ZeroSignal',
  'what makes zero signal different',
  'does zerosignal have an API I can call from python', // product name wins over the code veto
  // The regression case: the confident-wrong recovery answer.
  'I lost my passkey, how do I recover my account?',
  'how do I recover my account',
  // Required positive: on-chain scope.
  'is my data on the blockchain?',
  'is my data stored on-chain?',
  // Funding / payments.
  'how do I fund my account',
  'how do I add funds to my balance',
  'what does it cost to send a message',
  'how does payment work here',
  // First-person platform state (imperative, no question shape).
  'fund my account please',
  'reset my passkey',
  "what's my balance",
  // App-deixis + domain term.
  'who runs the models on this platform',
  'is this app private',
  // Operators / nodes / proxy (bare platform concepts).
  'what is an operator',
  'how do I run a node',
  'what is the proxy for',
]

// Prompts that MUST NOT trigger (general chat with no platform intent).
const NEGATIVES = [
  'hello there',
  'write me a haiku about the ocean',
  'what is the capital of France',
  'help me debug this stack trace',
  'summarize this article for me',
  'translate this sentence to Spanish',
  'what time is it in Tokyo',
]

// Adversarial negatives: they contain ZeroSignal vocabulary but the surrounding
// context places them in another domain. The out-of-domain veto must win.
const ADVERSARIAL_NEGATIVES = [
  'what is the modulo operator in python', // "operator" + question shape, vetoed by python/modulo
  'explain the ternary operator in javascript',
  'write a story about an account manager who loses everything', // "account", vetoed by story
  'compose a poem about my crypto wallet', // first-person "my wallet", vetoed by poem
  'how do I declare a function variable in rust', // "function"/"variable" are code, not platform
  'what does the bitwise operator do', // "operator", vetoed by bitwise
]

describe('isPlatformQuestion — positives (must trigger)', () => {
  for (const prompt of POSITIVES) {
    it(`fires: "${prompt}"`, () => {
      expect(isPlatformQuestion(prompt)).toBe(true)
    })
  }
})

describe('isPlatformQuestion — negatives (general chat, must not trigger)', () => {
  for (const prompt of NEGATIVES) {
    it(`defers: "${prompt}"`, () => {
      expect(isPlatformQuestion(prompt)).toBe(false)
    })
  }
})

describe('isPlatformQuestion — adversarial negatives (shared vocab, must not trigger)', () => {
  for (const prompt of ADVERSARIAL_NEGATIVES) {
    it(`defers: "${prompt}"`, () => {
      expect(isPlatformQuestion(prompt)).toBe(false)
    })
  }
})

describe('isPlatformQuestion — edges', () => {
  it('does not throw on an empty prompt', () => {
    expect(isPlatformQuestion('')).toBe(false)
  })

  it('is case-insensitive on the product name', () => {
    expect(isPlatformQuestion('ZEROSIGNAL')).toBe(true)
    expect(isPlatformQuestion('ZeRoSiGnAl')).toBe(true)
  })
})

describe('classifyPlatformQuestion — reports which rule fired (FP-rate observability)', () => {
  const cases: Array<{ prompt: string; rule: ReturnType<typeof classifyPlatformQuestion> }> = [
    { prompt: 'tell me about ZeroSignal', rule: 'product-name' },
    { prompt: 'who runs the models on this platform', rule: 'app-deixis' },
    { prompt: 'fund my account please', rule: 'first-person' },
    { prompt: 'what is an operator', rule: 'domain-question' },
    { prompt: 'hello there', rule: null },
    { prompt: 'what is the modulo operator in python', rule: null },
  ]
  for (const { prompt, rule } of cases) {
    it(`"${prompt}" → ${rule}`, () => {
      expect(classifyPlatformQuestion(prompt)).toBe(rule)
    })
  }
})

// Accepted false positives: prompts that fire the broad domain-question rule and
// slip the out-of-domain veto, yet are NOT about ZeroSignal. We deliberately do
// NOT tighten the veto to chase these (that is the deferred domain-term-tiering
// lever, and whack-a-mole was the router's documented anti-pattern). The heuristic
// commits nothing — it only makes docs available — so behavioral safety comes from
// the CONDITIONAL injected framing (renderInjectedDocsContext tells the model to
// ignore the docs and answer normally when the question is not about ZeroSignal),
// verified by hand on a weak model with no tools. These assertions
// document the accepted behavior so a later veto edit is a conscious contract change.
describe('isPlatformQuestion — accepted false positives (model is the disambiguator)', () => {
  const acceptedFps = [
    'in linear algebra, what is an operator?',
    'how do I check my bank account balance',
  ]
  for (const prompt of acceptedFps) {
    it(`fires (delegated to the model): "${prompt}"`, () => {
      expect(isPlatformQuestion(prompt)).toBe(true)
    })
  }
})
