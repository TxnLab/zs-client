// Settings → App accounts' Operators: whom a connected app may pay. It opens
// on the ones its grant pays now, and one transaction replaces the list.

import { useId, useMemo } from 'react'

import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'

import { OperatorPicker, useOperatorPick } from './operator-picker'

export function OperatorsDialog({
  open,
  onOpenChange,
  originLabel,
  approved,
  onConfirm,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  originLabel: string
  /** The operators the grant pays now. */
  approved: readonly bigint[]
  onConfirm: (operators: bigint[]) => void
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton={false}
        className="sm:max-w-115"
        data-testid="operators-dialog"
      >
        {/* Mounted afresh on each open, so each starts from the grant's own list. */}
        {open ? (
          <OperatorsBody
            originLabel={originLabel}
            approved={approved}
            onCancel={() => onOpenChange(false)}
            onConfirm={onConfirm}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  )
}

function OperatorsBody({
  originLabel,
  approved,
  onCancel,
  onConfirm,
}: {
  originLabel: string
  approved: readonly bigint[]
  onCancel: () => void
  onConfirm: (operators: bigint[]) => void
}) {
  const id = useId()
  const pick = useOperatorPick(approved)
  const changed = useMemo(
    () => pick.picked.size !== approved.length || approved.some((op) => !pick.picked.has(op)),
    [pick.picked, approved],
  )
  return (
    <>
      <DialogHeader>
        {/* The id is on a span: DialogTitle's own is what names the dialog. */}
        <DialogTitle className="break-all">
          <span id={`${id}-title`}>Operators {originLabel} can pay</span>
        </DialogTitle>
        <DialogDescription>
          Requests to any other operator are refused. Changing this doesn’t change your favorites.
        </DialogDescription>
      </DialogHeader>
      <OperatorPicker pick={pick} disabled={false} headingId={`${id}-title`} />
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onCancel}>
          Cancel
        </Button>
        <Button
          type="button"
          disabled={!changed || pick.status !== 'ready' || pick.problem !== null}
          onClick={() => onConfirm([...pick.picked])}
        >
          Save
        </Button>
      </DialogFooter>
    </>
  )
}
