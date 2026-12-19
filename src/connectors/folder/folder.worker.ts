// Dedicated worker for the local-folder connector: the walk, file reads,
// document extraction (in workers of its own, extract.ts), chunking, BM25
// build and every search run here, so a large folder never blocks the main
// thread. The picked FileSystemDirectoryHandle arrives by
// structured clone; Chromium lets a dedicated worker enumerate and read it
// under the permission the page already holds (it cannot ask for more).
// Same shape as src/chat/worker/extract.worker.ts: raw postMessage, replies
// correlated by requestId.

import { LocalFolderEngine } from './engine-core.ts'
import type { FolderWorkerRequest, FolderWorkerReply } from './engine.ts'

const engine = new LocalFolderEngine()

function post(msg: FolderWorkerReply): void {
  ;(self as unknown as Worker).postMessage(msg)
}

async function run(msg: FolderWorkerRequest): Promise<unknown> {
  switch (msg.op) {
    case 'load':
      return engine.load(msg.root, msg.json)
    case 'index':
      return engine.index(msg.root, msg.mode, (done, total) =>
        post({ type: 'zs-folder-engine', requestId: msg.requestId, progress: { done, total } }),
      )
    case 'search':
      return engine.search(msg.query, msg.limit)
    case 'read':
      return engine.read(msg.path, msg.range, msg.window)
    case 'list':
      return engine.list(msg.path, msg.limit)
    case 'isLoaded':
      return engine.isLoaded()
    case 'clear':
      return engine.clear()
  }
}

self.addEventListener('message', (event: MessageEvent<FolderWorkerRequest>) => {
  const msg = event.data
  if (msg?.type !== 'zs-folder-engine') return
  run(msg).then(
    (result) => post({ type: 'zs-folder-engine', requestId: msg.requestId, ok: true, result }),
    (err: unknown) =>
      post({
        type: 'zs-folder-engine',
        requestId: msg.requestId,
        ok: false,
        name: err instanceof Error ? err.name : 'Error',
        message: err instanceof Error ? err.message : String(err),
      }),
  )
})
