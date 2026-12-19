// Deleting a profile's connector state when its local data is discarded (an
// account move drops the source profile). Exact names, never a prefix scan:
// `zs-connectors-<cred>` holds sealed vendor tokens and `zs-folder-index-<cred>`
// an encrypted index of the user's local folder. Both are sealed under the
// source profile's key and so are inert to anyone else, but "nothing left
// behind" is the move's promise. Reached only by dynamic import behind the
// connectors flag, so builds without it carry none of this.

import { folderDbName } from './folder/store.ts'

export function connectorDbNames(credentialId: string): string[] {
  return [`zs-connectors-${credentialId}`, folderDbName(credentialId)]
}

function deleteDb(name: string): Promise<void> {
  return new Promise((resolve) => {
    const req = indexedDB.deleteDatabase(name)
    req.onsuccess = () => resolve()
    // Best-effort, like every other step of the discard: an error or a tab
    // still holding it open must not fail the move.
    req.onerror = () => resolve()
    req.onblocked = () => resolve()
  })
}

export async function deleteConnectorDbs(credentialId: string): Promise<void> {
  await Promise.all(connectorDbNames(credentialId).map(deleteDb))
}
