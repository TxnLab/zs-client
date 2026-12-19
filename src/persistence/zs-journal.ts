// The SDK Client's ticket journal: `zs-journal-<credentialId>`.
//
// A standalone database, following the `zs-mirror-<cred>` precedent, so the
// chat DB's `DB_VERSION` is not bumped for it. It is not the chat DB's
// `tickets` store either: the old reconciler drains those rows, and the two
// record shapes differ.
//
// **Plaintext.** A TicketRecord holds only what is public on chain (ids,
// addresses, amounts, a receipt's digest and counts), the same reason the
// `tickets` store is plaintext. No prompt or response content belongs here.
//
// Bound to one credential when built, never to the active one: a Client that
// outlives a profile switch keeps writing the payer it was built for. One
// journal object per credential, so the SDK's guard against two Clients
// sweeping one journal sees them as the same journal. That guard is per tab;
// tabs sharing a profile share this database, and keeping their sweeps apart
// is the host's job.
//
// Nothing here deletes the database: it is the only local record of a
// profile's open tickets. A profile retired by an account move leaves it
// behind, small and public.

import { ownsRecord, type TicketJournal, type TicketRecord } from '@txnlab/zerosignal'

const DB_NAME_PREFIX = 'zs-journal'
const DB_VERSION = 1
const STORE = 'tickets'

export function journalDbName(credentialId: string): string {
  return `${DB_NAME_PREFIX}-${credentialId}`
}

function openJournalDb(credentialId: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(journalDbName(credentialId), DB_VERSION)
    req.onupgradeneeded = () => {
      // Structured-cloned values, so the records' bigints and byte arrays
      // survive. Keyed by ticket id, as put replaces by it.
      if (!req.result.objectStoreNames.contains(STORE)) {
        req.result.createObjectStore(STORE, { keyPath: 'ticketId' })
      }
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

async function run<T>(
  credentialId: string,
  mode: IDBTransactionMode,
  op: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const db = await openJournalDb(credentialId)
  try {
    return await new Promise<T>((resolve, reject) => {
      // A strict commit reaches disk before it completes, as Go's journal
      // fsyncs: a reload must find what was journaled.
      const tx = db.transaction(STORE, mode, { durability: 'strict' })
      const req = op(tx.objectStore(STORE))
      // Resolved on commit, not on the request: a write the browser later
      // aborts must not read as journaled.
      tx.oncomplete = () => resolve(req.result)
      tx.onerror = () => reject(tx.error ?? req.error)
      tx.onabort = () => reject(tx.error ?? new Error('zs-journal: transaction aborted'))
    })
  } finally {
    db.close()
  }
}

const journals = new Map<string, TicketJournal>()

/** The SDK TicketJournal for one profile's payer; the same object every call. */
export function idbTicketJournal(credentialId: string): TicketJournal {
  let j = journals.get(credentialId)
  if (j === undefined) {
    j = newJournal(credentialId)
    journals.set(credentialId, j)
  }
  return j
}

function newJournal(credentialId: string): TicketJournal {
  return {
    async put(rec) {
      // Copied now, as the SDK's memory journal copies: the write lands after
      // the database opens, and a caller may change the record meanwhile.
      const copy = structuredClone(rec)
      await run(credentialId, 'readwrite', (s) => s.put(copy))
    },
    async delete(ticketId) {
      await run(credentialId, 'readwrite', (s) => s.delete(ticketId))
    },
    async list(payer, deployment) {
      const all = (await run(credentialId, 'readonly', (s) => s.getAll())) as TicketRecord[]
      // Oldest first, as the SDK's memory journal orders them, so a sweep
      // finishes the longest-stranded ticket first.
      return all
        .filter((r) => r.payer === payer && ownsRecord(deployment, r))
        .sort((a, b) =>
          a.createdAt !== b.createdAt
            ? a.createdAt - b.createdAt
            : a.ticketId < b.ticketId
              ? -1
              : a.ticketId > b.ticketId
                ? 1
                : 0,
        )
    },
  }
}
