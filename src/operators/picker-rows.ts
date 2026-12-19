// Pure row-shaping helpers for the model picker's list.
//
// A LEAF MODULE, deliberately. These run during the picker's render, and
// `catalog.ts` — their natural home — is the module three chat-surface suites mock
// wholesale to keep the real auth / catalog / operator-details chains out of a
// layout test. Living there, each one would have to be hand-reimplemented inside
// those mocks: a fabricated `composePickerRows` that returns its input would make
// the twin rows silently vanish in exactly the tests least likely to notice.
// Here, nothing mocks them and there is one implementation.
//
// Type-only import of `UniqueModelRow`, so this stays free of catalog.ts at
// runtime.

import { rowsByWireId } from '@txnlab/zerosignal/catalog'
import type { UniqueModelRow } from './catalog.ts'

export { rowsByWireId }

/**
 * A row's stable identity for keys, refs, keyboard focus and the mobile detail
 * pane — `modelId` no longer serves, because a split model contributes two rows.
 *
 * DERIVED, NOT STORED: no new state to keep in sync across probe waves. And the
 * plain arm returns today's exact strings, so every existing test that reaches a
 * row by `data-model-id` or by its listbox option id keeps passing.
 *
 * Note the twins need not share a `modelId` at all — each pass of
 * `uniqueModelRowVariants` picks its own cheapest default and
 * a merged row inherits that operator's spelling — so "the model id plus
 * a flag" is not a redundant encoding of one value.
 *
 * The attested arm's prefix ends in NUL rather than a readable separator. Model
 * ids really do contain colons (`llama3:8b`), so a `tee:` prefix collides with a
 * plain row for a model literally named `tee:<something>` — and the collision
 * would land the two on one ref, one keyboard slot and one detail card. NUL
 * cannot appear in a wire id, which retires the class rather than making it
 * unlikely.
 */
export function uniqueRowKey(row: UniqueModelRow): string {
  return row.teeAttestedOnly ? `tee\u0000${row.modelId}` : row.modelId
}

/**
 * The picker's list: every model, with an attested twin spliced in beside it
 * wherever one carries information.
 *
 * A twin is DROPPED when its plain partner already reads `teeAttestedOnly` —
 * every node serving that model is attested, so the two rows would be the same
 * row twice and the plain one already carries the badge. That single rule covers
 * the global-preference case too, because then every plain row reads true (and
 * `attestedRows` is the very same array).
 *
 * BADGED FIRST, PLAIN SECOND. Confidential hardware is the stronger option, so
 * it leads — a reader scanning the list sees that the model can be had attested
 * before they see that it can be had cheaply. The consequence to know about:
 * `DialogPickerBody` commits the top result on Enter while the user is narrowing
 * via search, so a type-and-Enter on a split model commits the PINNED variant.
 * That is the safe direction for a privacy constraint, but it is not free — if
 * that node's attestation later lapses the selection goes stale and banners,
 * which an unpinned commit never would.
 *
 * Adjacency is STRUCTURAL — the twins are spliced, never sorted into place. A
 * comparator tiebreak would have to agree with `compareUniqueModelRows`'s price
 * axes forever to keep a pair together, and twins can legitimately differ on
 * price (the attested default is often the pricier node).
 */
export function composePickerRows(
  rows: readonly UniqueModelRow[],
  attestedRows: readonly UniqueModelRow[],
): UniqueModelRow[] {
  if (attestedRows.length === 0) return [...rows]
  const byWireId = rowsByWireId(rows)
  const twins = new Map<UniqueModelRow, UniqueModelRow[]>()
  const orphans: UniqueModelRow[] = []
  for (const row of attestedRows) {
    const twin = byWireId.get(row.modelId)
    if (twin === row || twin?.teeAttestedOnly) continue
    if (!twin) {
      // Unreachable from correct input — the attested slice is a subset of the
      // plain one, so every attested row's spelling is covered by some plain row.
      // Appended rather than dropped so a future divergence surfaces as a visible
      // row out of order instead of a model that silently vanishes.
      orphans.push(row)
      continue
    }
    const list = twins.get(twin) ?? []
    list.push(row)
    twins.set(twin, list)
  }
  const out: UniqueModelRow[] = []
  for (const row of rows) {
    const t = twins.get(row)
    if (t) out.push(...t)
    out.push(row)
  }
  return orphans.length === 0 ? out : [...out, ...orphans]
}
