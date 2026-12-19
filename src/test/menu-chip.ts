/**
 * Strip the menu glyph from a copy string the way PasskeyTile's render does.
 *
 * The surfaces swap `⋮` for an inline chip (an aria-hidden SVG in the failure
 * register), so the rendered text has a hole where the character was. Tests
 * assert against the same string copy reviews use, minus the glyph,
 * rather than keeping a second chip-free copy of every sentence in sync.
 */
export function withoutChip(sentence: string): string {
  return sentence.replace('⋮', '').replace(/\s+/g, ' ').trim()
}
