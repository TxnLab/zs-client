import { useEffect, useRef, useState } from 'react'

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'

// Modal rename surface. The sidebar rows rename in place via an inline
// input, but that affordance lives inside the (dismissed-on-mobile)
// sidebar sheet — so the mobile corner action menu needs a standalone
// dialog to rename the active conversation. Empty/whitespace-only input
// normalizes to `null`, matching the `conversationRenamed` reducer, which
// lets the auto-derive-from-first-message path re-engage.
export type RenameConversationDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  currentTitle: string | null
  onSubmit: (title: string | null) => void
}

export function RenameConversationDialog({
  open,
  onOpenChange,
  currentTitle,
  onSubmit,
}: RenameConversationDialogProps) {
  const [value, setValue] = useState(currentTitle ?? '')
  const inputRef = useRef<HTMLInputElement>(null)

  // Re-seed the draft from the current title each time the dialog opens, so
  // opening, editing, cancelling, and re-opening starts from the persisted
  // value. Select-all on open mirrors the inline rename affordance.
  useEffect(() => {
    if (!open) return
    setValue(currentTitle ?? '')
    queueMicrotask(() => {
      inputRef.current?.focus()
      inputRef.current?.select()
    })
  }, [open, currentTitle])

  const commit = () => {
    const next = value.trim()
    onSubmit(next.length > 0 ? next : null)
    onOpenChange(false)
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/* No close X — the footer's Cancel button already dismisses. */}
      <DialogContent showCloseButton={false} className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Rename chat</DialogTitle>
          <DialogDescription>
            Give this conversation a name you&apos;ll recognize.
          </DialogDescription>
        </DialogHeader>
        <form
          onSubmit={(e) => {
            e.preventDefault()
            commit()
          }}
        >
          <Label htmlFor="rename-conversation-input" className="sr-only">
            Conversation name
          </Label>
          <Input
            id="rename-conversation-input"
            ref={inputRef}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            placeholder="New chat"
            data-testid="rename-conversation-input"
            autoComplete="off"
          />
          <DialogFooter className="mt-4">
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit">Save</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
