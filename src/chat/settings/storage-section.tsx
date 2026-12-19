import { useCallback, useRef, useState } from 'react'
import { useDispatch } from 'react-redux'
import { Download, Upload } from 'lucide-react'

import { Button } from '@/components/ui/button'
import { Separator } from '@/components/ui/separator'
import type { AppDispatch } from '../../state/store'
import { useCodec } from '../../state/provider'
import { runHydration } from '../../state/conversation/hydration'
import {
  exportHistoryBackup,
  importHistoryBackup,
  HistoryBackupError,
} from '../../persistence/history-backup'
import { Fieldset, SettingRow } from './setting-row'
import { SyncStatusCard } from './sync-status-card'

// Settings → Storage. Two ways history leaves this browser, both carrying
// verbatim AGE ciphertext and both same-passkey-only by construction (the
// destination re-derives the identical DEK and the at-rest AAD is
// record-ID-only, so the bytes decrypt on the other side with no ceremony).
//
// **Sync your chats** (persistence/mirror/) is continuous, and offers two
// targets for the same tree. A *folder* the user picks — one their Dropbox /
// Drive / iCloud / OneDrive / Syncthing client already syncs — gives them the
// same history on their other computers, but needs the File System Access API
// and so is desktop-Chromium only. A *bucket* they own reaches every browser,
// phones included, and on a server they host themselves involves no other
// company at all. Both are offered wherever both work; neither is a fallback for the
// other. The backup pair below stays regardless, as the one-shot story.
//
// **Back up / restore** is the one-shot pair. Back up downloads the
// conversations as a versioned
// JSON file; restore merges such a file into the active profile's DB
// (additive, dedupe-by-id) and re-hydrates. Neither ever leaves the encrypted
// store as plaintext, so unlike the single-chat Markdown export there is NO
// plaintext warning — instead we state plainly that it only opens on the same
// passkey.
//
// Still planned: the space-used meter and delete-all. Note that when delete-all
// lands it has to reckon with a
// connected folder — its planned copy ("There is no copy anywhere else") is
// false once one exists, and "delete here" vs "delete everywhere" becomes a
// real choice rather than a rhetorical one.

type Status = { kind: 'ok' | 'error'; text: string } | null

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`
}

export function StorageSection() {
  const dispatch = useDispatch<AppDispatch>()
  const codec = useCodec()
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const [exporting, setExporting] = useState(false)
  const [importing, setImporting] = useState(false)
  const [backupStatus, setBackupStatus] = useState<Status>(null)
  const [restoreStatus, setRestoreStatus] = useState<Status>(null)

  const onBackup = useCallback(async () => {
    setExporting(true)
    setBackupStatus(null)
    try {
      const { conversations } = await exportHistoryBackup()
      setBackupStatus({
        kind: 'ok',
        text:
          conversations === 0
            ? 'No chats to back up yet — an empty backup was saved.'
            : `Saved a backup of ${plural(conversations, 'chat')}.`,
      })
    } catch {
      setBackupStatus({ kind: 'error', text: 'Could not create the backup. Try again.' })
    } finally {
      setExporting(false)
    }
  }, [])

  const onRestoreClick = useCallback(() => {
    fileInputRef.current?.click()
  }, [])

  const onFileChange = useCallback(
    async (event: React.ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0]
      // Reset so the same file can be re-selected (re-import is idempotent).
      event.target.value = ''
      if (!file) return
      setImporting(true)
      setRestoreStatus(null)
      try {
        const text = await file.text()
        const counts = await importHistoryBackup(text)
        // Refresh the sidebar/slice from the now-merged store.
        await runHydration(dispatch, codec)
        const skipped = counts.conversationsSkipped
        setRestoreStatus({
          kind: 'ok',
          text:
            counts.conversationsAdded === 0 && skipped > 0
              ? `Everything in this backup was already here — ${plural(skipped, 'chat')} skipped.`
              : `Restored ${plural(counts.conversationsAdded, 'chat')} and ${plural(
                  counts.messagesAdded,
                  'message',
                )}.${skipped > 0 ? ` ${plural(skipped, 'chat')} already present (skipped).` : ''}`,
        })
      } catch (err) {
        setRestoreStatus({
          kind: 'error',
          text:
            err instanceof HistoryBackupError
              ? err.message
              : 'Could not restore from this file. Try again.',
        })
      } finally {
        setImporting(false)
      }
    },
    [dispatch, codec],
  )

  return (
    <section data-testid="settings-storage-section" className="flex flex-col gap-5">
      <Fieldset title="Sync your chats" aside="Encrypted end to end">
        <SyncStatusCard />
      </Fieldset>

      <Separator />

      <Fieldset title="Back up chats" aside="Encrypted end to end">
        <SettingRow
          label="Download a backup"
          description="Saves all of your chats to a single file. The backup stays encrypted — it's only usable on this account's passkey, and isn't a shareable transcript or a way to move chats to a different account."
        >
          <div className="flex flex-col gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                void onBackup()
              }}
              disabled={exporting}
              data-testid="settings-storage-backup"
              className="self-start"
            >
              <Download />
              <span>{exporting ? 'Saving…' : 'Back up chats'}</span>
            </Button>
            {backupStatus ? (
              <p
                data-testid="settings-storage-backup-status"
                className={
                  backupStatus.kind === 'error'
                    ? 'text-xs text-destructive'
                    : 'text-[11.5px] text-muted-foreground'
                }
              >
                {backupStatus.text}
              </p>
            ) : null}
          </div>
        </SettingRow>
      </Fieldset>

      <Separator />

      <Fieldset title="Restore from backup">
        <SettingRow
          label="Restore from a file"
          description="Reads a backup made with this same passkey and adds its chats back. Chats you already have are left untouched, so importing the same file twice is safe."
        >
          <div className="flex flex-col gap-2">
            <input
              ref={fileInputRef}
              type="file"
              accept="application/json,.json"
              hidden
              data-testid="settings-storage-restore-input"
              onChange={(event) => {
                void onFileChange(event)
              }}
            />
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={onRestoreClick}
              disabled={importing}
              data-testid="settings-storage-restore"
              className="self-start"
            >
              <Upload />
              <span>{importing ? 'Restoring…' : 'Restore from backup'}</span>
            </Button>
            {restoreStatus ? (
              <p
                data-testid="settings-storage-restore-status"
                className={
                  restoreStatus.kind === 'error'
                    ? 'text-xs text-destructive'
                    : 'text-[11.5px] text-muted-foreground'
                }
              >
                {restoreStatus.text}
              </p>
            ) : null}
          </div>
        </SettingRow>
      </Fieldset>
    </section>
  )
}
