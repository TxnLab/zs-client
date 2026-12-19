// Brave ships the File System Access API switched off, so a capable browser
// reads as unsupported. It gets a fix rather than a rejection, wherever a
// folder is picked: folder sync (sync/folder-screen.tsx) and the local-folder
// connector (Settings → Connectors).

import { useEffect, useState } from 'react'

import { detectBrave, detectBraveDesktop } from '../persistence/mirror/capability'

/** The one flag that stands between Brave and a working folder sync. */
export const BRAVE_FLAG_URL = 'brave://flags/#file-system-access-api'

/**
 * Brave is a capable browser that has simply switched this off, so it gets a
 * fix rather than a rejection. Resolved in an effect because Brave's probe is
 * async; `false` until it answers, which is the correct default for the ~100%
 * of users who are not on Brave.
 */
export function useIsBraveDesktop(): boolean {
  return useProbe(detectBraveDesktop)
}

/** Brave on any platform: Shields' cookie blocking is the same on a phone. */
export function useIsBrave(): boolean {
  return useProbe(detectBrave)
}

function useProbe(probe: () => Promise<boolean>): boolean {
  const [brave, setBrave] = useState(false)
  useEffect(() => {
    let live = true
    void probe().then((result) => {
      if (live) setBrave(result)
    })
    return () => {
      live = false
    }
  }, [probe])
  return brave
}

/**
 * What to do about Brave, spelled out.
 *
 * The address is deliberately not a link: Chromium blocks web pages from
 * navigating to internal `brave://` / `chrome://` URLs, so an anchor here would
 * look clickable and do nothing. Plain selectable text is the honest affordance.
 */
export function BraveFlagInstructions({
  blocked = 'folder sync can’t start',
  testId = 'sync-folder-brave',
}: {
  /** What the switched-off API stops, finishing "…switched off by default, so ___." */
  blocked?: string
  testId?: string
} = {}) {
  return (
    <div
      data-testid={testId}
      className="flex flex-col gap-2 rounded-[10px] border border-dashed border-(--zs-line) p-4 text-[12.5px] leading-[1.55] text-muted-foreground"
    >
      <p>
        Brave has the File System Access API switched off by default, so {blocked}. Turning it on
        takes a moment:
      </p>
      <ol className="flex list-decimal flex-col gap-1 pl-4">
        <li>
          Copy <span className="text-foreground select-all">{BRAVE_FLAG_URL}</span> into Brave’s
          address bar. Brave blocks links to its own settings pages, so it has to be pasted or
          typed.
        </li>
        <li>
          Set <span className="text-foreground">File System Access API</span> to{' '}
          <span className="text-foreground">Enabled</span>.
        </li>
        <li>Relaunch Brave, then come back to this page.</li>
      </ol>
      <p>
        Brave keeps it off to reduce fingerprinting. With it on, a site still can’t reach anything
        until you pick a folder for it — and this one only ever touches the folder you choose.
      </p>
    </div>
  )
}
