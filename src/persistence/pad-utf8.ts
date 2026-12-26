/**
 * `text` with spaces after it up to `bytes` of UTF-8, the length a sealed copy
 * gives away. Counted in bytes, since a string's own length counts an emoji as
 * two and it takes four. Text that is longer already is left as it is.
 */
export function padUtf8(text: string, bytes: number): string {
  return text + ' '.repeat(Math.max(0, bytes - utf8Length(text)))
}

export const utf8Length = (text: string): number => new TextEncoder().encode(text).length
