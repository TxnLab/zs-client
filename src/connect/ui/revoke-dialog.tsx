// The confirm before an app is switched off, for a grant and for an account an
// earlier version gave it: it can't be undone. A dialog, not a passkey prompt:
// nothing here hands a key out, and every transaction pays the user's own
// account, or the record an old account's switch-off leaves.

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

import { CONTROL_LABEL, type SwitchOffCopy } from '../app-row-copy'

export function RevokeDialog({
  open,
  onOpenChange,
  copy,
  onConfirm,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Null while its row has not been read. */
  copy: SwitchOffCopy | null
  onConfirm: () => void
}) {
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
