import { useState } from 'react'
import { ChevronDown, Cloud, FolderOpen, Lock, Smartphone } from 'lucide-react'

import { cn } from '@/lib/utils'
import { LaneCard } from '../funding/funding-screens'
import { detectFolderLane, type MirrorUnsupportedReason } from '../persistence/mirror/capability'
import type { SyncLane } from './constants'

// Screen 1 — the branching first choice, in the order most users need it:
// another device first (the case nearly every device after the first one is),
// then a folder, then a bucket.

/**
 * Why the folder lane is on screen but cannot be taken.
 *
 * Deliberately not "Safari can't…", which is what the design frames say: the
 * same `no-picker` answer comes back from Firefox, and naming the wrong browser
 * at a Firefox user reads as the app not knowing what it is looking at. The
 * remedy is identical either way, so the sentence names it and skips the
 * diagnosis. (Brave gets its own, more specific instruction on the folder
 * screen itself, where the flag is actually actionable.)
 */
const FOLDER_DISABLED_REASON: Record<MirrorUnsupportedReason, string> = {
  'no-picker':
    'This browser can’t hand a folder to a web page. Use Chrome or Edge for this option, or a bucket.',
  'no-writable':
    'This browser will only hand over folders it can read, and this has to write to one. Use Chrome or Edge, or a bucket.',
  'insecure-context':
    'Folder access needs a secure (https) connection, and this page is not on one. Use a bucket, or open the app over https.',
  'no-window': '',
  'no-fetch': '',
}

export function LaneChoiceScreen({ onChoose }: { onChoose: (lane: SyncLane) => void }) {
  const folder = detectFolderLane()

  return (
    <>
      <div className="flex flex-col gap-2.5">
        <LaneCard
          icon={Smartphone}
          iconAccent
          accent
          title="I already sync on another device"
          sub="Scan the code or paste the string from that device’s Settings → Storage."
          onClick={() => onChoose('device2')}
        />

        {folder.state !== 'absent' ? (
          <div className="flex flex-col gap-1.5">
            <LaneCard
              icon={FolderOpen}
              title="A folder on this computer"
              sub={
                folder.state === 'disabled'
                  ? FOLDER_DISABLED_REASON[folder.reason]
                  : 'Pick a folder your Dropbox, iCloud Drive, Syncthing or similar already syncs.'
              }
              disabled={folder.state === 'disabled'}
              chevron={folder.state === 'available'}
              onClick={() => onChoose('folder')}
            />
            {folder.state === 'available' ? (
              <p className="pl-1 font-mono text-[11px] tracking-[0.04em] text-muted-foreground">
                Desktop Chrome / Edge only
              </p>
            ) : null}
          </div>
        ) : null}

        <LaneCard
          icon={Cloud}
          title="My own storage bucket"
          sub="Works in every browser, including phones. Filebase, Cloudflare R2, Amazon S3, or a server you run."
          onClick={() => onChoose('bucket')}
        />

        {folder.state === 'absent' ? (
          // Said only where the folder lane was dropped, which is the phone —
          // the one surface where the honest advice is "not here".
          <p className="text-[13px] leading-snug text-muted-foreground">
            Easiest on a computer — set it up there, then scan the code here.
          </p>
        ) : null}
      </div>

      <PrivacyDisclosure />
    </>
  )
}

/**
 * The one place the "why is this safe" explanation lives.
 *
 * Not `PrivacyNote` from `funding-screens.tsx`: that is a fixed one-liner about
 * ZeroSignal never asking for personal information, which is a different claim
 * about a different flow. This screen's question is what the storage operator
 * can see, and the answer is two sentences the user opens when they want them.
 */
function PrivacyDisclosure() {
  const [open, setOpen] = useState(false)
  return (
    <div className="mt-2">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        data-testid="sync-privacy-disclosure"
        className="flex items-center gap-1.5 font-mono text-[11px] tracking-[0.04em] text-muted-foreground transition-colors hover:text-foreground"
      >
        <Lock aria-hidden className="size-3.5 text-(--zs-accent)" />
        How private is this?
        <ChevronDown
          aria-hidden
          className={cn('size-3.5 transition-transform duration-200', open && 'rotate-180')}
        />
      </button>
      {/* Hidden, never unmounted.

          This screen's content is centred in the pane, so a panel that appears
          out of nothing pushes all three lane cards upward at the instant of
          the click — the classic cost of centring. Rendering it always and
          hiding it with `visibility` reserves exactly the box it will occupy,
          so opening it changes nothing but its own opacity.

          `visibility: hidden` rather than a hardcoded height: the sentence
          wraps to a different number of lines in the dialog, on the route, and
          below the rail collapse, so the only reservation that is right at
          every width is the element itself. It is also the one hiding
          mechanism that takes the panel out of the accessibility tree and the
          tab order, which `opacity-0` does not. The screen rests slightly
          higher for it, a trade made for stability. */}
      <p
        aria-hidden={!open}
        data-testid="sync-privacy-panel"
        className={cn(
          'mt-2.5 max-w-[52ch] text-[12.5px] leading-[1.55] text-muted-foreground',
          !open && 'invisible',
        )}
      >
        Wherever your chats land sees ciphertext, file counts, sizes and timing — never content.
        Only this account’s passkey can open them.
        {/* The design calls for a "How sync works ↗" link here. The docs page
            it points at is being written separately and has no URL yet, so
            the link is left out rather than shipped dead — this is the slot. */}
      </p>
    </div>
  )
}
