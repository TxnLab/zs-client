// Settings → App accounts' Rename, for a grant of the user's own. The name is
// this account's alone, so nothing is sent and no fee is paid.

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
import { Input } from '@/components/ui/input'

import { MAX_GRANT_NAME, cleanGrantName } from '../agent-names'
import { ErrorLine, Field } from './grant-fields'

export function RenameDialog({
  open,
  onOpenChange,
  title,
  name,
  onSave,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  /** What it is called now; empty for a grant with no name on this device. */
  name: string
  /** Resolves once the name is kept; the dialog then closes. */
  onSave: (name: string) => Promise<void>
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent showCloseButton={false} className="sm:max-w-100" data-testid="rename-dialog">
        {open ? (
          <RenameBody
            title={title}
            name={name}
            onSave={onSave}
            onClose={() => onOpenChange(false)}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  )
}

function RenameBody({
  title,
  name,
  onSave,
  onClose,
}: {
  title: string
  name: string
  onSave: (name: string) => Promise<void>
  onClose: () => void
}) {
  const id = useId()
  const [text, setText] = useState(name)
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)
  const next = cleanGrantName(text)
  const canSave = next !== '' && next !== name && !saving
  const save = async () => {
    if (!canSave) return
    setSaving(true)
    setFailed(false)
    try {
      await onSave(next)
      onClose()
    } catch {
      setFailed(true)
      setSaving(false)
    }
  }
  return (
    <>
      <DialogHeader>
        <DialogTitle className="break-all">Rename {title}</DialogTitle>
        <DialogDescription>Only you can see it. Its secrets don’t change.</DialogDescription>
      </DialogHeader>
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault()
          void save()
        }}
      >
        <Field id={`${id}-name`} label="Name">
          <Input
            id={`${id}-name`}
            autoComplete="off"
            maxLength={MAX_GRANT_NAME}
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
        </Field>
        {failed ? (
          <ErrorLine urgent>Could not save the name on this device. Try again.</ErrorLine>
        ) : null}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>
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
