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

export type DeleteConversationDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  mode: 'single' | 'bulk'
  count: number
  title?: string
  onConfirm: () => void
}

export function DeleteConversationDialog({
  open,
  onOpenChange,
  mode,
  count,
  title,
  onConfirm,
}: DeleteConversationDialogProps) {
  const isBulk = mode === 'bulk'
  const heading = isBulk
    ? `Delete ${count} chat${count === 1 ? '' : 's'}?`
    : `Delete "${title ?? 'this chat'}"?`
  const body = isBulk
    ? 'All selected chats will be permanently removed.'
    : 'This chat will be permanently removed.'

  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{heading}</AlertDialogTitle>
          <AlertDialogDescription>{body}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={onConfirm}>
            Delete
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
