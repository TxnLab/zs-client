// Dev-grade card for the local-folder connector on /dev/connectors. Production
// UI comes from the connectors design session; this exists to pick a folder,
// watch it index, and time it.

import { useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'

import {
  detectBraveDesktop,
  type ReadFolderUnsupportedReason,
} from '../../persistence/mirror/capability.ts'
import { folderController, type FolderPhase } from './folder.ts'
import { folderSummary } from './summary.ts'
import {
  FOLDER_MAX_DOCUMENT_BYTES,
  FOLDER_MAX_FILE_BYTES,
  FOLDER_MAX_HTML_BYTES,
  FOLDER_MAX_NOTES,
  FOLDER_MAX_VISITED,
} from './walk.ts'

const UNSUPPORTED: Record<ReadFolderUnsupportedReason, string> = {
  'no-picker':
    "This browser can't open a local folder: Safari and Firefox don't have the directory " +
    'picker. Use desktop Chrome, Edge or another Chromium browser.',
  handheld: 'Local folders need a desktop browser. Phones and tablets have no folder picker.',
  'insecure-context': 'Folder access needs a secure (https) page.',
  'no-window': 'Loading…',
}

const PHASE: Record<FolderPhase, string> = {
  unsupported: 'unsupported',
  none: 'no folder',
  'needs-permission': 'needs reconnecting',
  indexing: 'indexing…',
  ready: 'ready',
  idle: 'connected',
  error: 'error',
}

function kib(bytes: number): string {
  return bytes >= 1024 * 1024
    ? `${(bytes / (1024 * 1024)).toFixed(2)} MiB`
    : `${(bytes / 1024).toFixed(1)} KiB`
}

export function LocalFolderCard({ chatPanel }: { chatPanel: (connected: boolean) => ReactNode }) {
  const controller = folderController()
  const subscribe = useMemo(() => controller.subscribe.bind(controller), [controller])
  const view = useSyncExternalStore(subscribe, () => controller.view())
  const [brave, setBrave] = useState(false)

  useEffect(() => {
    void controller.refresh()
    void detectBraveDesktop().then(setBrave)
  }, [controller])

  const { capability, phase, name, permission, stats, error, progress } = view
  const busy = phase === 'indexing'
  const connected = name !== null && permission === 'granted'

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          Local folder
          <Badge
            variant={phase === 'needs-permission' || phase === 'error' ? 'destructive' : 'outline'}
          >
            {PHASE[phase]}
            {progress && ` ${progress.done.toLocaleString()} / ${progress.total.toLocaleString()}`}
          </Badge>
        </CardTitle>
        <CardDescription>
          Obsidian vaults, Markdown folders and projects: notes, PDF, Word and HTML files (code is
          counted, not searched). Read-only; indexed in this browser and sealed under your passkey,
          with secrets redacted. Only what the model lists, searches and reads leaves the device:
          file paths and titles, matching snippets, and files it opens, to the operator you route
          to. Skips dot-entries, .gitignore matches, dependency and build folders, key files and
          other types; notes over {kib(FOLDER_MAX_FILE_BYTES)}, PDF and Word files over{' '}
          {kib(FOLDER_MAX_DOCUMENT_BYTES)}, HTML over {kib(FOLDER_MAX_HTML_BYTES)}; stops at{' '}
          {FOLDER_MAX_NOTES.toLocaleString()} files or {FOLDER_MAX_VISITED.toLocaleString()} items
          scanned.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3 text-sm">
        {!capability.supported ? (
          <p className="text-muted-foreground">
            {UNSUPPORTED[capability.reason]}
            {brave &&
              capability.reason === 'no-picker' &&
              ' Brave ships the picker switched off: enable brave://flags/#file-system-access-api.'}
          </p>
        ) : (
          <>
            {name !== null && (
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium">{name}</span>
                <span className="text-muted-foreground">permission: {permission ?? '…'}</span>
              </div>
            )}
            <div className="flex flex-wrap gap-2">
              {name === null ? (
                <Button size="sm" disabled={busy} onClick={() => void controller.connect()}>
                  Pick folder
                </Button>
              ) : (
                <>
                  {permission !== 'granted' && (
                    <Button size="sm" disabled={busy} onClick={() => void controller.reconnect()}>
                      Reconnect folder
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy || !connected}
                    onClick={() => void controller.reindex('incremental')}
                  >
                    Re-index
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy || !connected}
                    onClick={() => void controller.reindex('full')}
                  >
                    Full re-index
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => void controller.connect()}
                  >
                    Pick another folder
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => void controller.disconnect()}
                  >
                    Disconnect
                  </Button>
                </>
              )}
            </div>
            {phase === 'needs-permission' && (
              <p className="text-amber-500">
                The browser needs you to allow access again (usually after a restart). Chat
                won&apos;t offer the folder tools until you reconnect.
              </p>
            )}
            {error && <p className="text-destructive">{error}</p>}
            {stats && (
              <table className="w-fit font-mono text-xs">
                <tbody>
                  <tr>
                    <td className="pr-4 text-muted-foreground">files / chunks</td>
                    <td>
                      {stats.notes.toLocaleString()} / {stats.chunks.toLocaleString()}
                      {stats.byKind &&
                        ` (${stats.byKind.markdown + stats.byKind.text} notes · ${stats.byKind.pdf} PDF · ${stats.byKind.docx} Word · ${stats.byKind.html} HTML)`}
                      {stats.stopped === 'notes' && ' (stopped at the file cap)'}
                      {stats.stopped === 'scan' && ' (stopped at the scan budget)'}
                    </td>
                  </tr>
                  <tr>
                    <td className="pr-4 text-muted-foreground">file bytes / sealed index</td>
                    <td>
                      {kib(stats.noteBytes)} / {kib(stats.indexBytes)}
                    </td>
                  </tr>
                  <tr>
                    <td className="pr-4 text-muted-foreground">skipped</td>
                    <td>
                      {stats.skipped.hidden} hidden · {stats.skipped.ignored} ignored ·{' '}
                      {stats.skipped.dependency} dependency dirs · {stats.skipped.secret} key files
                      · {stats.skipped.code} code · {stats.skipped.type} other types ·{' '}
                      {stats.skipped.size} too large · {stats.skipped.gone} vanished ·{' '}
                      {stats.skipped.name} unreadable names · {stats.skipped.notext ?? 0} no text ·{' '}
                      {stats.skipped.failed ?? 0} failed · {stats.skipped.timeout ?? 0} timed out ·{' '}
                      {stats.skipped.budget ?? 0} over budget
                    </td>
                  </tr>
                  <tr>
                    <td className="pr-4 text-muted-foreground">profile / scanned</td>
                    <td>
                      {folderSummary(stats)} · {stats.visited.toLocaleString()} entries ·{' '}
                      {stats.redacted} redacted
                    </td>
                  </tr>
                  <tr>
                    <td className="pr-4 text-muted-foreground">last indexed</td>
                    <td>
                      {new Date(stats.lastIndexedAt).toLocaleString()} ({stats.mode})
                    </td>
                  </tr>
                  <tr>
                    <td className="pr-4 text-muted-foreground">ms</td>
                    <td>
                      {stats.ms.total} total · walk {stats.ms.walk} · read {stats.ms.read} · chunk{' '}
                      {stats.ms.chunk} · bm25 {stats.ms.bm25} · seal+store {stats.ms.seal}
                    </td>
                  </tr>
                </tbody>
              </table>
            )}
            {name !== null && chatPanel(connected)}
          </>
        )}
      </CardContent>
    </Card>
  )
}
