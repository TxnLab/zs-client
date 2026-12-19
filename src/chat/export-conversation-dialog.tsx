import { Loader2 } from 'lucide-react'

import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'

// One-time plaintext warning shown before a single-conversation Markdown
// export is produced.
// The exported transcript is unencrypted and leaves the app's encrypted
// store, so the confirm step makes that explicit before any file is written.
//
// The heading is intentionally generic (no conversation title) so a long
// title can't wrap it. While the export is in flight the buttons disable and
// the action shows a spinner — converting a long conversation from the
// encrypted store can take a moment.
//
// The "Include images" toggle (default off) controls whether images embed as
// inline base64 (renders in some previewers, but bloats the raw file) or are
// replaced with a compact placeholder so the transcript stays readable as
// plaintext.
export type ExportConversationDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  exporting: boolean
  includeImages: boolean
  onIncludeImagesChange: (next: boolean) => void
  onConfirm: () => void
}

export function ExportConversationDialog({
  open,
  onOpenChange,
  exporting,
  includeImages,
  onIncludeImagesChange,
  onConfirm,
}: ExportConversationDialogProps) {
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Export chat as Markdown?</AlertDialogTitle>
          <AlertDialogDescription>
            The exported file is unencrypted plaintext and will leave the app&apos;s encrypted
            store. Anyone with access to the downloaded file can read the full chat.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <label className="flex items-start gap-3 rounded-md text-sm text-foreground">
          <Checkbox
            checked={includeImages}
            onCheckedChange={(checked) => onIncludeImagesChange(checked === true)}
            disabled={exporting}
            className="mt-0.5"
          />
          <span>
            Include images
            <span className="block text-xs text-muted-foreground">
              Embeds images as large encoded data. Leave off for a smaller, more readable file.
            </span>
          </span>
        </label>
        <AlertDialogFooter>
          {/* Plain buttons (not AlertDialogCancel/Action) so the dialog
           * stays open while the export runs — the parent controls `open`
           * and closes it on completion. */}
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={exporting}>
            Cancel
          </Button>
          <Button onClick={onConfirm} disabled={exporting}>
            {exporting ? (
              <>
                <Loader2 className="animate-spin" />
                Exporting…
              </>
            ) : (
              'Export'
            )}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
