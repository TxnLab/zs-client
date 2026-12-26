// Settings → App accounts' Limits, for a grant of the user's own: when it ends,
// what it can spend in a day, and how many requests can be open at once. One
// group sets them all.

import { useId, useState } from 'react'

import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'

import { type LimitsChange, depositChange } from '../agent-plan'
import { depositLine } from '../agent-row-copy'
import { formatUsdExact } from '../amount'
import { NO_LIMIT } from '../grant-plan'
import type { AgentGrant } from '../grant-rows'
import type { StartLimitsArgs } from '../grant-runs'
import {
  type ExpiryChoice,
  ExpiryField,
  MAX_SLOTS,
  SlotsField,
  UsdField,
  expiryOf,
  limitOf,
  slotsOf,
} from './grant-fields'

type Limits = Pick<StartLimitsArgs, 'change' | 'takeSpare' | 'maxDeposit'>

export function LimitsDialog({
  open,
  onOpenChange,
  title,
  agent,
  onConfirm,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  /** The row's grant, as last read. */
  agent: AgentGrant | null
  onConfirm: (limits: Limits) => void
}) {
  return (
    <Dialog open={open && agent !== null} onOpenChange={onOpenChange}>
      <DialogContent showCloseButton={false} className="sm:max-w-115" data-testid="limits-dialog">
        {/* Mounted afresh on each open, so each starts from the grant's own. */}
        {open && agent ? (
          <LimitsBody
            title={title}
            agent={agent}
            onCancel={() => onOpenChange(false)}
            onConfirm={onConfirm}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  )
}

function LimitsBody({
  title,
  agent,
  onCancel,
  onConfirm,
}: {
  title: string
  agent: AgentGrant
  onCancel: () => void
  onConfirm: (limits: Limits) => void
}) {
  const id = useId()
  // As they were when it opened: the list is read again under it, and a field
  // must not come to mean another change than the one the user set out on.
  const [before] = useState(agent)
  const [expiry, setExpiry] = useState<ExpiryChoice>('keep')
  const dailyBefore = before.dailyLimit === NO_LIMIT ? '' : formatUsdExact(before.dailyLimit)
  const slotsBefore = before.slots.toString()
  const [daily, setDaily] = useState(dailyBefore)
  const [slotsText, setSlotsText] = useState(slotsBefore)
  // Another tool can have set what these fields don't take: a larger daily
  // limit, or more requests at once, or a deposit too small for one. A field
  // left as it was keeps that, and never stops another from being changed.
  const most = before.slots > BigInt(MAX_SLOTS) ? Number(before.slots) : MAX_SLOTS
  const dailyLimit = daily === dailyBefore ? before.dailyLimit : limitOf(daily)
  const slots = slotsText === slotsBefore ? before.slots : slotsOf(slotsText, most)
  const deposit = slots === null ? null : depositChange(before, slots)
  // With the number as it was too: requests that were open when it was lowered
  // held some of the deposit back.
  const takeSpare = deposit !== null && deposit.back > 0n
  // It is the active keys that hold the number (../agent-plan's planLimits).
  const hasSecret = before.keys.some((key) => key.state !== 'revoked')
  const changed =
    expiry !== 'keep' || dailyLimit !== before.dailyLimit || slots !== before.slots || takeSpare
  const canSave = changed && dailyLimit !== null && deposit !== null
  const save = () => {
    if (!canSave || slots === null) return
    // Only what was changed: another device can have changed the rest since.
    const change: LimitsChange = {
      ...(expiry !== 'keep' && { expiresAt: expiryOf(expiry, before.expiresAt, Date.now()) }),
      ...(dailyLimit !== before.dailyLimit && { dailyLimit }),
      ...(slots !== before.slots && { slots }),
    }
    onConfirm({ change, takeSpare, maxDeposit: deposit.add })
  }
  return (
    <>
      <DialogHeader>
        <DialogTitle className="break-all">{title}: limits</DialogTitle>
        <DialogDescription>These hold for all of its secrets together.</DialogDescription>
      </DialogHeader>
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault()
          save()
        }}
      >
        <div className="flex flex-wrap gap-4">
          <ExpiryField
            id={`${id}-expiry`}
            label="Ends"
            value={expiry}
            onChange={setExpiry}
            current={before.expiresAt}
          />
          <UsdField
            id={`${id}-daily`}
            label="Daily limit"
            value={daily}
            onChange={setDaily}
            invalid={dailyLimit === null}
            placeholder="None"
          />
        </div>
        <SlotsField
          id={`${id}-slots`}
          hint={
            slots === null
              ? `A whole number from 1 to ${most}.`
              : (depositLine(before, slots) ??
                (hasSecret
                  ? 'How many can be running at the same time.'
                  : 'You can change this once the grant has a secret that works.'))
          }
          value={slotsText}
          onChange={setSlotsText}
          invalid={slots === null}
          disabled={!hasSecret}
        />
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onCancel}>
            Cancel
          </Button>
          <Button type="submit" disabled={!canSave}>
            Save
          </Button>
        </DialogFooter>
      </form>
    </>
  )
}
