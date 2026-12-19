import { ImagePlus, Lightbulb, Shuffle, Wand2 } from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { type ModelInfo, servesImageEdit, servesImageGen } from '../stream/operator-details'

/** Light, low-stakes prompts for the empty-state "Surprise me" quick action. */
export const SURPRISE_PROMPTS = [
  // Creative
  'Write a six-word story that ends with a twist.',
  'Invent a brand-new color and describe what it feels like to look at.',
  'Write a haiku about a city waking up at dawn.',
  'Describe an ordinary morning from the point of view of the family dog.',
  // Learning
  'Explain quantum entanglement to a curious ten-year-old.',
  'Teach me one surprising fact about the deep ocean and why it matters.',
  "Walk me through how a single email actually travels from my outbox to someone's inbox.",
  "What's a common myth most people believe, and what's the real story?",
  // Perspective-shifting
  'Give me a question worth sitting with for the rest of the day.',
  'Describe how someone 200 years from now might judge a habit we consider normal today.',
  'Reframe "being stuck" as something useful — make the case in a few sentences.',
  // Practical
  'Plan a cozy weekend with no spending.',
  'Give me a 5-minute desk stretch routine I can do without standing up.',
  "Suggest three small ways to make tomorrow morning calmer than today's.",
  // Playful
  'Give me three unconventional uses for a paperclip.',
  'Settle it: is a hot dog a sandwich? Argue one side with full conviction.',
  "Make up a plausible-sounding holiday and tell me how it's celebrated.",
  "Write a one-paragraph news headline and lead story from an alternate reality where humans discovered electricity in the 14th century instead of the 18th. What is the biggest 'modern' scandal of that era?",
  'Act as a time traveler from 2126, 100 years in the future.',
  'Act as a very dramatic, slightly overworked toaster that is currently having an existential crisis because it was asked to toast a bagel instead of sourdough. Interview me about why humans depend so heavily on breakfast.',
  "Create a brief entry for a 'mythical creature' that is a hybrid of a common household appliance and an animal. Describe its habitat, its diet, and its one magical ability.",
  // Roleplay
  "You're an alien food critic reviewing Earth snacks for a galactic magazine. You find human food baffling and a little dangerous. Say hello and ask me what I'm eating.",
  "You're a pigeon who runs this park like a mob boss. Everything is a negotiation, and the currency is breadcrumbs. Greet me as someone who just wandered onto your turf.",
  'You\'re a sharp-tongued 1950s diner waitress mid-rush. You call everyone "hon" and have already formed an opinion about me. Take my order.',
  "You're the minor, deeply weary god of lost remote controls. You know where every vanished clicker ends up. Introduce yourself and ask what I've lost.",
  "You're a daytime soap-opera matriarch, and everything is a betrayal of operatic proportions. Sweep into the room and ask me what's wrong, bracing for the worst.",
  "You're a stern figure-skating judge from the old Soviet school who scores everyday life. Greet me, then ask what I've done today so far so you can rate it.",
  "You're the rubber duck on my desk who is secretly a very calm therapist. Greet me gently and ask how I'm really doing today.",
  "You're a fortune cookie that's gone rogue and refuses to write vague nonsense anymore. Introduce yourself and offer me a fortune — a real one.",
  "You're a grumpy troll who guards a stone bridge. You don't take coin — only riddles. Greet me and tell me the toll before I can cross.",
  "You're a Cold-War spy who thinks we're both undercover. Whisper a greeting, let me know my cover may be blown, and wait for my response.",
] as const

export type QuickActionId = 'ideas' | 'image-gen' | 'image-edit' | 'surprise'

export interface QuickAction {
  id: QuickActionId
  label: string
  icon: LucideIcon
}

/**
 * Empty-state quick actions. `ideas` opens a popover of starter prompts; the
 * image actions pre-fill the composer; `surprise` submits a random prompt in one
 * press (falling back to a fill when the model isn't ready).
 */
export const QUICK_ACTIONS: readonly QuickAction[] = [
  { id: 'ideas', label: 'Ideas', icon: Lightbulb },
  { id: 'image-gen', label: 'Image generation', icon: ImagePlus },
  { id: 'image-edit', label: 'Image edit', icon: Wand2 },
  { id: 'surprise', label: 'Surprise me', icon: Shuffle },
]

/**
 * Curated starter prompts behind the "Ideas" pill. `label` is the concise menu
 * entry; `prompt` is the template dropped into the composer (caret at end) for
 * the user to finish and edit.
 */
export const IDEA_PROMPTS: ReadonlyArray<{ label: string; prompt: string }> = [
  // Writing & communication
  { label: 'Draft an email', prompt: 'Help me write a clear, friendly email to ' },
  {
    label: 'Improve my writing',
    prompt: 'Rewrite the following to be clearer and more concise, keeping my voice:\n\n',
  },
  {
    label: 'Reply to a message',
    prompt: 'Help me write a polite, professional reply to this message:\n\n',
  },
  // Thinking & deciding
  {
    label: 'Weigh a decision',
    prompt: "Help me think through a decision. The options I'm weighing are ",
  },
  { label: 'Pros and cons', prompt: 'Lay out the main pros and cons of ' },
  { label: 'Plan something', prompt: 'Help me make a step-by-step plan to ' },
  // Learning & understanding
  {
    label: 'Explain simply',
    prompt: 'Explain this in plain language, with a simple analogy:\n\n',
  },
  { label: 'Summarize', prompt: 'Summarize the key points of the following:\n\n' },
  { label: 'Brainstorm', prompt: 'Brainstorm a list of creative ideas for ' },
  // Building
  {
    label: 'Review my code',
    prompt: 'Review this code for bugs and suggested improvements:\n\n',
  },
  {
    label: 'Debug an error',
    prompt: "Help me figure out what's causing this error:\n\n",
  },
  {
    label: 'Explain this code',
    prompt: 'Explain what this code does, step by step:\n\n',
  },
]

/**
 * Turns a raw idea `prompt` into a one-line composer-placeholder preview:
 * collapses the trailing paste-target newlines to a single line, and appends an
 * ellipsis to open-ended stems (those that don't already end in a colon) so the
 * fill-in-the-blank intent reads clearly. e.g. "Lay out the main pros and cons
 * of " -> "Lay out the main pros and cons of…".
 */
export function ideaPlaceholderPreview(prompt: string): string {
  const collapsed = prompt.replace(/\s+/g, ' ').trim()
  return collapsed.endsWith(':') ? collapsed : `${collapsed}…`
}

/**
 * Does a quick action's intended modality match the manually-selected model?
 * Mirrors the composer's `sendMode` capability read: a model "does image gen"
 * when it outputs image AND advertises the generation factor, "does image edit"
 * when it outputs image AND advertises the edit factor; everything else is text.
 * Ideas and Surprise both want a text model. Used to decide whether pressing a
 * pill should keep the user's manual pick or fall back to Auto.
 */
export function quickActionMatchesModel(id: QuickActionId, info: ModelInfo | null): boolean {
  if (!info) return false
  const producesImage = (info.outputModalities ?? []).some((m) => m.toLowerCase() === 'image')
  const canGen = producesImage && servesImageGen(info)
  const canEdit = producesImage && servesImageEdit(info)
  switch (id) {
    case 'image-gen':
      return canGen
    case 'image-edit':
      return canEdit
    case 'ideas':
    case 'surprise':
      return !canGen && !canEdit
  }
}
