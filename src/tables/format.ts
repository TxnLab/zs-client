/** A number as the card and query output print it: 12 significant digits, so
 *  float noise from summing (0.1 + 0.2) never reaches the model, with no
 *  trailing zeros and no `-0`. */
export function formatNumber(x: number): string {
  if (!Number.isFinite(x)) return ''
  const n = Number(x.toPrecision(12))
  return Object.is(n, -0) ? '0' : String(n)
}
