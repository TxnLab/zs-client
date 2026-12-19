import { useState, useSyncExternalStore } from 'react'
import { Check, FolderOpen } from 'lucide-react'

import { Button } from '@/components/ui/button'
import {
  detectMirrorCapability,
  type MirrorUnsupportedReason,
} from '../persistence/mirror/capability'
import { connectFolder } from '../persistence/mirror/engine'
import {
  getMirrorStatus,
  subscribeMirrorStatus,
  type MirrorStatus,
} from '../persistence/mirror/status'
import { BraveFlagInstructions, useIsBraveDesktop } from './brave-flag'
import { providerCopy } from './sync-copy'

// Screen 3 — one step, one card.
//
// Two things the copy has to be straight about, because both are permanent
// properties rather than gaps to be filled in later:
//
//   - **It is desktop-Chromium only.** The File System Access API does not
//     exist on Safari, Firefox, iOS, or Chrome for Android.
//   - **We cannot find their Dropbox folder for them.** A page can neither
//     enumerate the filesystem nor read an absolute path — `showDirectoryPicker`
//     returns a handle whose only readable identity is its leaf name. So the
//     user points us at the folder and we recognise it afterwards, and a folder
//     we do not recognise is reported as "not recognised", never as "this will
//     not work".

function unsupportedCopy(reason: MirrorUnsupportedReason | undefined): string {
  switch (reason) {
    case 'insecure-context':
      return 'Folder sync needs a secure (https) connection.'
    case 'no-writable':
      return 'This browser can open folders but not write to them, so folder sync is unavailable here — a storage bucket works instead.'
    default:
      // Brave is named with its caveat rather than listed as though it works
      // out of the box: it ships the API disabled. A Brave user normally gets
      // the specific instructions below instead of this line, but the vendor
      // probe can come back false (older builds, a shields-hardened profile),
      // and this must not send them off to install a browser they already run.
      return 'Folder sync needs a Chromium-based desktop browser — Chrome, Edge, Arc, or Brave with its File System Access API flag switched on. On this browser, sync to a storage bucket instead.'
  }
}

function useMirrorStatus(): MirrorStatus {
  return useSyncExternalStore(subscribeMirrorStatus, getMirrorStatus, getMirrorStatus)
}

export function FolderScreen() {
  const capability = detectMirrorCapability()
  const isBraveDesktop = useIsBraveDesktop()
  const status = useMirrorStatus()
  const [busy, setBusy] = useState(false)

  const chosen = status.connected === true && status.backend !== 's3' ? status.targetName : null
  const caveat = chosen ? providerCopy(status) : null

  return (
    <div
      className="flex flex-col gap-4 rounded-[18px] border border-border bg-card p-5"
      data-testid="sync-folder-card"
    >
      {!capability.supported ? (
        // Only `no-picker` is the flag's doing. An insecure origin or a
        // write-incapable handle is a different problem, and Brave would be
        // just as stuck with the flag on — so those keep their own message.
        isBraveDesktop && capability.reason === 'no-picker' ? (
          <BraveFlagInstructions />
        ) : (
          <p data-testid="sync-folder-unsupported" className="text-[12.5px] text-muted-foreground">
            {unsupportedCopy(capability.reason)}
          </p>
        )
      ) : chosen ? (
        <>
          <div className="flex flex-wrap items-center gap-3">
            <FolderOpen aria-hidden className="size-5 shrink-0 text-(--zs-accent)" />
            <span
              className="min-w-0 flex-1 font-mono text-[13px] break-all text-foreground"
              data-testid="sync-folder-path"
            >
              {chosen}
            </span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="rounded-full"
              disabled={busy}
              data-testid="sync-folder-change"
              onClick={() => {
                setBusy(true)
                void connectFolder().finally(() => setBusy(false))
              }}
            >
              Change
            </Button>
          </div>
          {caveat ? (
            <p
              className="flex items-start gap-2 text-[12.5px] leading-[1.55] text-muted-foreground"
              data-testid="sync-folder-provider"
            >
              <Check aria-hidden className="mt-0.5 size-3.5 shrink-0 text-(--zs-accent)" />
              {caveat}
            </p>
          ) : null}
        </>
      ) : (
        <>
          <p className="text-[13px] leading-snug text-muted-foreground">
            Pick a folder your Dropbox, iCloud Drive, Syncthing or similar already watches. Your
            other computers get the same history, still encrypted.
          </p>
          <Button
            type="button"
            variant="outline"
            className="self-start rounded-full"
            disabled={busy}
            data-testid="sync-folder-choose"
            onClick={() => {
              setBusy(true)
              void connectFolder().finally(() => setBusy(false))
            }}
          >
            <FolderOpen aria-hidden />
            {busy ? 'Choosing…' : 'Choose folder'}
          </Button>
        </>
      )}
    </div>
  )
}
