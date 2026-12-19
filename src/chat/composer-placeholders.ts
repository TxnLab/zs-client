// Composer placeholder copy. The first-message moment is where trust is
// set, so the new-chat placeholder carries the privacy thesis through tone
// (embodiment over declaration) rather than an auditable claim.

/**
 * Placeholder shown while a conversation is empty (no messages sent yet). The
 * warm, conversational register now lives in the greeting above the composer,
 * so this stays in a distinct functional/privacy register to complement it
 * rather than echo it — a single fixed line, not a rotating pool.
 */
export const NEW_CHAT_PLACEHOLDER = 'Ask anything privately...'

/**
 * Steady-state placeholder once a conversation has at least one message.
 */
export const ACTIVE_CHAT_PLACEHOLDER = 'Write a message...'

/**
 * Image-output placeholders. The send button no longer signals image mode
 * (it always renders an up-arrow now), so image-output models steer input
 * through the placeholder instead. Keyed off the composer's live `sendMode`:
 * a gen+edit model reads "create…" by default and flips to "edits…" once a
 * seed image is attached.
 */
export const IMAGE_GEN_PLACEHOLDER = 'Describe the image to create…'
export const IMAGE_EDIT_PLACEHOLDER = 'Describe your edits…'

/**
 * Regex matching ANY composer placeholder. Tests that just need a handle on
 * the composer textarea can match this regardless of the conversation state
 * or the selected model's send mode.
 */
export const ANY_COMPOSER_PLACEHOLDER = new RegExp(
  [NEW_CHAT_PLACEHOLDER, ACTIVE_CHAT_PLACEHOLDER, IMAGE_GEN_PLACEHOLDER, IMAGE_EDIT_PLACEHOLDER]
    .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|'),
)
