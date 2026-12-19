/**
 * The "attested" chip vocabulary, and the picker row's badge built from it.
 *
 * WHY A LEAF MODULE RATHER THAN REUSING `teeAttestationChip` DIRECTLY. That
 * function answers a question about ONE node and its prose says so — "the node's
 * attestation", "the very key your prompt is sealed to". A picker row's claim is
 * about a SET of nodes, so calling it with a fabricated `TeeAttestationState`
 * would put a single-node sentence on a multi-node row, and would need a state
 * object no store ever produced. Sharing the three presentation values and
 * nothing else keeps the two consumers speaking one vocabulary while each says
 * something true.
 *
 * The parity is asserted in `model-detail.test.tsx`, so a future edit to one tone
 * or word cannot silently leave the picker and the detail card disagreeing about
 * what "attested" looks like.
 */

import { Cpu } from 'lucide-react'

import { cn } from '@/lib/utils'

/**
 * The shared presentation of an ATTESTED verdict — the one status both the row
 * badge and the detail card's chip render, and the only one emerald is allowed
 * to mean (SPEC §3c: never promote on a self-reported field).
 */
export const TEE_ATTESTED_CHIP = {
  word: 'attested',
  Icon: Cpu,
  tone: 'text-emerald-700 dark:text-emerald-300',
} as const

/**
 * Row-level badge: every node behind this picker row passed attestation in THIS
 * browser.
 *
 * The `title` states what picking the row DOES, because that is the part the user
 * cannot see: the row carries a routing pin, so this badge is a commitment and
 * not just a label. It deliberately says "in this browser" rather than "is
 * attested" — the verdict is this client's own, is bounded by a display grace,
 * and the strict per-request gate can still refuse the node a minute later while
 * its key rotates.
 */
export function TeeAttestedRowBadge({ className }: { className?: string }) {
  const { Icon, word, tone } = TEE_ATTESTED_CHIP
  return (
    <span
      data-testid="model-picker-row-tee-attested"
      title="Every node serving this row passed hardware attestation in this browser. Picking it keeps this model's requests on attested nodes."
      className={cn(
        'inline-flex shrink-0 items-center gap-1 rounded bg-emerald-400/15 px-1.5 py-0.5 text-[10px] leading-none',
        tone,
        className,
      )}
    >
      <Icon aria-hidden className="size-2.5" />
      {word}
    </span>
  )
}
