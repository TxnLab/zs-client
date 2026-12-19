/**
 * Render an Algorand address as a short, recognizable label
 * (`XXXX…YYYY`). Addresses ≤ 12 chars (impossible for real Algorand
 * addresses, but defensible for shorthand input or test fixtures) are
 * passed through unchanged.
 */
export function abbreviateAddress(addr: string): string {
  if (addr.length <= 12) return addr
  return `${addr.slice(0, 4)}…${addr.slice(-4)}`
}
