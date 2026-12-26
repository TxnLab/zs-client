/**
 * Carries the names of the user's own grants to their other devices, when they
 * have turned chat sync on, in the folder or bucket they picked for it.
 *
 * Each device writes every name it knows, its peers' included, and merges what
 * the others wrote (mergeGrantNames), so all of them end up with the same rows
 * whatever order the files arrive in. Nothing is ever taken for deleted because
 * a file lacks it, so a name once sent stays: one that may yet be forgotten
 * (GrantName.pending) isn't sent.
 *
 * Reached only by dynamic import behind the literal `VITE_ZS_CONNECT` flag
 * (../state/grant-name-sync), so a build without Connect syncs chats alone.
 */
import { noteCompanionDirty, setMirrorCompanion } from '../persistence/mirror/engine'
import type { CompanionFiles, MirrorCompanion } from '../persistence/mirror/companion'
import {
  type GrantName,
  grantNameId,
  grantNamesMerged,
  isGrantName,
  listGrantNames,
  mergeIntoGrantNames,
  onGrantNamesChanged,
} from './agent-names'
import { connectCodecs, type ConnectCodecClient } from './connect-codecs'

const FORMAT_VERSION = 1

function serialize(rows: readonly GrantName[]): string {
  const names = rows
    .map(({ network, escrowAppId, grantId, name, nextKey, updatedAt }) => ({
      network,
      escrowAppId,
      grantId,
      name,
      nextKey,
      updatedAt,
    }))
    // In one order, so two devices with the same rows write the same text.
    .sort((a, b) => (grantNameId(a) < grantNameId(b) ? -1 : 1))
  return JSON.stringify({ v: FORMAT_VERSION, names })
}

/** The rows of one device's file. What isn't one, or is of a later format, is left out. */
function parse(text: string): GrantName[] {
  let file: unknown
  try {
    file = JSON.parse(text)
  } catch {
    return []
  }
  const { v, names } = (file ?? {}) as { v?: unknown; names?: unknown }
  if (v !== FORMAT_VERSION || !Array.isArray(names)) return []
  return names.filter(isGrantName).filter((row) => !row.pending)
}

export interface GrantNameSyncArgs {
  client: ConnectCodecClient
  mainAddress: string
  credentialId: string
}

export function grantNameCompanion(args: GrantNameSyncArgs): MirrorCompanion {
  const codec = async () => (await connectCodecs(args.client, args.mainAddress)).store
  /** This device's rows as they are sent; null while there are none. */
  const read = async () => {
    const rows = await listGrantNames(args.credentialId, await codec())
    const mine = rows.filter((row) => !row.pending)
    return mine.length === 0 ? null : serialize(mine)
  }
  let synced: string | null = null
  const sync = async (files: CompanionFiles) => {
    const theirs = (await files.readPeers()).flatMap(parse)
    if ((await mergeIntoGrantNames(args.credentialId, theirs, await codec())) > 0) {
      grantNamesMerged()
    }
    const text = await read()
    // Against what is there, never against a note of what was sent: the target
    // may be another folder than last time.
    if (text !== null && (await files.readOwn()) !== text) await files.writeOwn(text)
    synced = text
  }
  return { dir: 'grants', sync, changed: async () => (await read()) !== synced }
}

/** Starts syncing the account's names. Returns what stops it. */
export function startGrantNameSync(args: GrantNameSyncArgs): () => void {
  const stop = setMirrorCompanion(grantNameCompanion(args))
  onGrantNamesChanged(noteCompanionDirty)
  return () => {
    onGrantNamesChanged(null)
    stop()
  }
}
