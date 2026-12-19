// The confirm before an app is switched off: the one step in Settings → App
// accounts that spends the user's ALGO on a record that never comes back. A
// dialog, not a passkey prompt (the plan's decision): nothing here hands a
// key out, and every transaction pays the user's own account or the record.

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'

import { CONTROL_LABEL, switchOffCopy } from '../app-row-copy'
import type { AppRow } from '../app-rows'

export function RevokeDialog({
  open,
  onOpenChange,
  originLabel,
  row,
  onConfirm,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  originLabel: string
  row: AppRow | null
  onConfirm: () => void
}) {
  const copy = row ? switchOffCopy(originLabel, row) : null
  return (
    <AlertDialog open={open && copy !== null} onOpenChange={onOpenChange}>
      <AlertDialogContent className="sm:max-w-115" data-testid="revoke-dialog">
        <AlertDialogHeader>
          <AlertDialogTitle className="break-all">{copy?.title}</AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="flex flex-col gap-2">
              {copy?.refusal ? (
                <p data-testid="revoke-dialog-refusal">{copy.refusal}</p>
              ) : (
                copy?.body.map((paragraph) => <p key={paragraph}>{paragraph}</p>)
              )}
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          {copy && !copy.refusal ? (
            <AlertDialogAction onClick={onConfirm}>{CONTROL_LABEL['switch-off']}</AlertDialogAction>
          ) : null}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
