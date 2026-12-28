import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useState,
  type ReactNode,
} from 'react'
import { Provider, useDispatch } from 'react-redux'
import { startAppListening, store, type AppDispatch } from './store.ts'
import { registerConversationListeners } from './conversation/listeners.ts'
import { registerBodyIndexListeners } from '../chat/conversation-body-index-listeners.ts'
import { registerPersistenceListeners } from './conversation/persistence-listeners.ts'
import {
  publishMirrorIngested,
  registerCrossTabListeners,
} from './conversation/cross-tab-listeners.ts'
import { conversationsMerged } from './conversation/slice.ts'
import { dropMirror, installMirror } from '../persistence/mirror/engine.ts'
import { registerJournalListeners } from '../diagnostics/journal-listeners.ts'
import { registerDiagnosticsPurgeListeners } from '../diagnostics/purge-listeners.ts'
import { runHydration } from './conversation/hydration.ts'
import { createAgeCodec, hydrate, type EncryptionCodec } from '../persistence/index.ts'
import { setActiveCredentialId as setPersistenceActiveCredentialId } from '../persistence/idb.ts'
import { setActiveCredentialId as setDiagnosticsActiveCredentialId } from '../diagnostics/idb-storage.ts'
import { useSession } from '../auth/session-provider.tsx'
import { isRecoveryInFlight } from '../auth/route-gate.ts'
import { diagnosticsStore } from '../diagnostics/store.ts'
import { journalStore } from '../diagnostics/journal.ts'
import { diagnosticsEnabled } from '../diagnostics/enabled.ts'
import { useGrantNameSync } from './grant-name-sync.ts'
import { startTicketReconciler } from './ticket-reconciler.ts'
import { installSearchIndexCodec, dropSearchIndexCodec } from '../rag/index-store.ts'
import {
  installUserPromptCodec,
  dropUserPromptCodec,
  loadGlobalUserPrompt,
} from './user-prompt/store.ts'

// `useLayoutEffect` on the client, `useEffect` on the server. AppStoreProvider
// renders in the prerendered SPA shell (RootDocument, outside <ClientOnly>), so
// a bare useLayoutEffect would emit React's "useLayoutEffect does nothing on the
// server" warning into the prerender/build log. Effects don't run during
// prerender anyway, so degrading to useEffect there is behaviourally identical.
const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect

export const CodecContext = createContext<EncryptionCodec | null>(null)

export function useCodec(): EncryptionCodec {
  const codec = useContext(CodecContext)
  if (!codec) throw new Error('useCodec must be used inside AppStoreProvider')
  return codec
}

export function AppStoreProvider({ children }: { children: ReactNode }) {
  const session = useSession()
  const sessionClient = session.client
  const credentialId = session.credentialId
  // Same `session.ready && publicKey !== null` signal HydrationGate uses —
  // hoisted so derive() and the gate share one source of truth.
  const sessionReady = session.ready && session.publicKey !== null

  // The real `dek.content` codec — null until session is ready and the
  // worker has derived its purpose-bound AGE identity (rootKey never
  // leaves the vault; only the derived identity does). Per the multi-
  // account / at-rest codec decision, both chat persistence and the
  // diagnostics rings inherit this single codec instance.
  const [codec, setCodec] = useState<EncryptionCodec | null>(null)

  // Establish the per-profile IDB DB target as a LAYOUT effect, not a passive
  // one. React flushes passive effects child-before-parent, and the ticket
  // reconciler boots from a passive effect in the HydrationGate *child* (gated
  // on `sessionReady` alone). If this register were set in the codec passive
  // effect below, the child's startup sweep would call openDb() before this
  // parent effect ran, and openDb() would reject with "no active credentialId
  // set". A parent layout effect runs before *all* passive effects (child
  // included), so the register is pointed at the just-unlocked profile before
  // any descendant reads it — making "sessionReady implies active credential"
  // hold for every consumer. Kept independent of the codec so the (plaintext)
  // ticket store's reconciler stays decoupled from dek.content derivation.
  useIsomorphicLayoutEffect(() => {
    if (!sessionReady || !sessionClient || !credentialId) {
      // Clear the active credential at the persistence + diagnostics
      // module level so any later read (defensive) fails loud rather
      // than landing in the wrong profile's DB.
      setPersistenceActiveCredentialId(null)
      setDiagnosticsActiveCredentialId(null)
      return
    }
    setPersistenceActiveCredentialId(credentialId)
    setDiagnosticsActiveCredentialId(credentialId)
  }, [sessionReady, sessionClient, credentialId])

  useEffect(() => {
    if (!sessionReady || !sessionClient || !credentialId) {
      setCodec(null)
      // The global user-prompt store rides the same dek.content codec; drop it
      // (and its decrypt-once send-path cache) when the session isn't ready.
      dropUserPromptCodec()
      return
    }
    // The per-profile IDB DB target is already established by the layout effect
    // above (runs in the commit phase, before this passive effect), so the codec
    // derivation and any consumer read land on the right profile's DB.
    let cancelled = false
    void (async () => {
      try {
        const identity = await sessionClient.derive('dek.content')
        if (cancelled) return
        const built = await createAgeCodec(identity)
        if (cancelled) return
        setCodec(built)
        // Reuse the dek.content codec for the profile-global user prompt
        // (the prompt is content, encrypted under dek.content). Warm the
        // decrypt-once cache
        // so the synchronous send path can read it without an IDB round-trip.
        installUserPromptCodec(built, credentialId)
        void loadGlobalUserPrompt()
      } catch (err) {
        // Codec derivation failure is fatal for persistence consumers, but
        // not for the auth surface. Surface to console — the chat surface
        // will stay gated (codec stays null) until the next session-ready
        // flip, mirroring how the route gate handles partial vault state.
        console.error('[zs/codec] failed to derive dek.content codec', err)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [sessionReady, sessionClient, credentialId])

  // The `dek.search_index` codec — a sibling DEK to dek.content (distinct HKDF
  // info string ⇒ a cryptographically independent identity). Backs the
  // encrypted, rebuildable RAG index store. Because the index is
  // rebuildable derived data, this codec carries NO recovery/migration
  // machinery — on /recover or /migrate the index is dropped and rebuilt, not
  // carried — so it lives in its own effect, off the dek.content codec gate.
  // Derivation failure is non-fatal: the RAG store degrades to building the
  // index in memory when the codec is absent.
  useEffect(() => {
    if (!sessionReady || !sessionClient || !credentialId) {
      dropSearchIndexCodec()
      return
    }
    let cancelled = false
    void (async () => {
      try {
        const identity = await sessionClient.derive('dek.search_index')
        if (cancelled) return
        const built = await createAgeCodec(identity)
        if (cancelled) return
        installSearchIndexCodec(built, credentialId)
      } catch (err) {
        console.error('[zs/codec] failed to derive dek.search_index codec', err)
      }
    })()
    return () => {
      cancelled = true
      dropSearchIndexCodec()
    }
  }, [sessionReady, sessionClient, credentialId])

  // The `dek.connectors` codec, for the chat pipeline's connector tools
  // (src/connectors/chat-connectors.ts). Nothing is warmed here: the chat view
  // warms the vendors on in the chat being read. Absent from builds without
  // the connectors flag.
  useEffect(() => {
    if (!(import.meta.env.VITE_ZS_CONNECTORS === '1')) return
    // Imported on demand: a static import from here would put the connector
    // modules in the app's startup chunks even in builds without the flag.
    const modules = () =>
      Promise.all([
        import('../connectors/codec-store.ts'),
        import('../connectors/chat-connectors.ts'),
      ])
    const drop = () =>
      void modules()
        .then(([key, tools]) => {
          key.dropConnectorsCodec()
          tools.resetConnectorTools()
        })
        .catch(() => {})
    if (!sessionReady || !sessionClient || !credentialId) {
      drop()
      return
    }
    let cancelled = false
    void (async () => {
      try {
        const [key] = await modules()
        const identity = await sessionClient.derive(key.CONNECTORS_DEK_INFO)
        if (cancelled) return
        const built = await createAgeCodec(identity)
        if (cancelled) return
        key.installConnectorsCodec(built, credentialId)
      } catch (err) {
        console.error('[zs/codec] failed to derive dek.connectors codec', err)
      }
    })()
    return () => {
      cancelled = true
      drop()
    }
  }, [sessionReady, sessionClient, credentialId])

  // The `dek.mirror` codec — a third sibling DEK, backing the optional folder
  // mirror (persistence/mirror/). Its own info string because this is the one
  // key whose ciphertext deliberately LEAVES the machine, into whatever sync
  // client the user pointed us at; purpose-binding keeps a folder blob from
  // ever standing in for an at-rest one. Same passkey ⇒ same `dek.mirror` on
  // every device, which is what makes the folder readable on the other end
  // with no key ceremony.
  //
  // Derivation failure is non-fatal in exactly the way the RAG codec's is: the
  // mirror stays off and chatting is untouched. It is gated on `codec` too,
  // because ingest writes records that must be decryptable under dek.content.
  useEffect(() => {
    if (!sessionReady || !sessionClient || !credentialId || !codec) {
      dropMirror()
      return
    }
    let cancelled = false
    void (async () => {
      try {
        const identity = await sessionClient.derive('dek.mirror')
        if (cancelled) return
        const mirrorCodec = await createAgeCodec(identity)
        if (cancelled) return
        installMirror(mirrorCodec, codec, credentialId, {
          // A remote record landing under a running stream is the ugliest
          // race available, so the mirror asks the live slice which
          // conversations to leave alone rather than guessing.
          getBusyConversationIds: () => {
            const conversations = store.getState().conversation.conversations
            const busy = new Set<string>()
            for (const id of conversations.ids as string[]) {
              const entity = conversations.entities[id]
              if (entity?.streamingMessageId || entity?.compactionInProgress) busy.add(id)
            }
            return busy
          },
          onIngested: (conversationIds, removedIds) => {
            void (async () => {
              try {
                const { conversations } = await hydrate(codec)
                const merged = conversations.filter((c) => conversationIds.includes(c.id))
                store.dispatch(conversationsMerged({ conversations: merged, removedIds }))
                // Only this tab holds the mirror's Web Lock, so the others
                // are told over the shared session channel.
                publishMirrorIngested(conversationIds, removedIds)
              } catch (err) {
                console.warn('[zs/mirror] failed to apply ingested records', err)
              }
            })()
          },
        })
      } catch (err) {
        console.error('[zs/codec] failed to derive dek.mirror codec', err)
      }
    })()
    return () => {
      cancelled = true
      dropMirror()
    }
  }, [sessionReady, sessionClient, credentialId, codec])

  // The names of the user's own spending grants travel in the mirror beside the
  // chats. Apart from the mirror's own effect: neither has to be there first.
  useGrantNameSync(session)

  useEffect(() => {
    // Conversation + journal listeners are codec-free; register
    // unconditionally so they're live across the codec-derivation window.
    const unsubConv = registerConversationListeners(startAppListening)
    const unsubJournal = registerJournalListeners(startAppListening)
    const unsubDiagPurge = registerDiagnosticsPurgeListeners(startAppListening)
    // Body-search index maintenance is codec-free (it re-syncs from the slice's
    // cleartext and clears on sessionCleared); the initial build takes the
    // codec directly from the modal via useCodec(). Register unconditionally.
    const unsubBodyIndex = registerBodyIndexListeners(startAppListening)
    if (!codec) {
      return () => {
        unsubConv()
        unsubJournal()
        unsubDiagPurge()
        unsubBodyIndex()
      }
    }
    const unsubPersist = registerPersistenceListeners(startAppListening, codec)
    const unsubCrossTab =
      typeof BroadcastChannel === 'undefined'
        ? () => {}
        : registerCrossTabListeners(startAppListening, store.dispatch, { codec })
    return () => {
      unsubConv()
      unsubJournal()
      unsubDiagPurge()
      unsubBodyIndex()
      unsubPersist()
      unsubCrossTab()
    }
  }, [codec])

  return (
    <Provider store={store}>
      <HydrationGate codec={codec} sessionReady={sessionReady}>
        <CodecContext.Provider value={codec}>{children}</CodecContext.Provider>
      </HydrationGate>
    </Provider>
  )
}

function HydrationGate({
  codec,
  sessionReady,
  children,
}: {
  codec: EncryptionCodec | null
  sessionReady: boolean
  children: ReactNode
}) {
  const dispatch = useDispatch<AppDispatch>()

  useEffect(() => {
    if (!sessionReady) return
    if (!codec) return
    let cancelled = false
    void (async () => {
      if (cancelled) return
      await runHydration(dispatch, codec)
    })()
    return () => {
      cancelled = true
    }
  }, [sessionReady, dispatch, codec])

  // Flush-on-vault-unlock seam for the diagnostics + journal
  // rings. `sessionReady` flipping true is the vault-unlock
  // signal; the codec must exist before we install — otherwise
  // diagnostics would seal under a placeholder and drift from the
  // chat persistence path (the atomic-across-consumers invariant).
  // Gated on `diagnosticsEnabled()` so the `hayai-diagnostics`
  // database is never opened on builds that ship without the
  // surface.
  useEffect(() => {
    if (!sessionReady) return
    if (!codec) return
    if (!diagnosticsEnabled()) return
    void diagnosticsStore.installCodec(codec)
    void journalStore.installCodec(codec)
    return () => {
      diagnosticsStore.dropCodec()
      journalStore.dropCodec()
    }
  }, [sessionReady, codec])

  // Ticket reconciler — boots when the vault unlocks (so the session-tx
  // signer is available), stops on lock / unmount. Unlike the diagnostics
  // codec install above, this is INTENTIONALLY gated on `sessionReady` alone,
  // NOT on `codec`: the ticket store is plaintext, so the reconciler must stay
  // decoupled from dek.content derivation and keep running even if that codec
  // fails. What
  // this child effect's startup sweep relies on — the active IDB credential —
  // is guaranteed by the parent's layout effect (see AppStoreProvider above),
  // which runs before any descendant passive effect.
  useEffect(() => {
    if (!sessionReady) return
    const stop = startTicketReconciler()
    return () => {
      stop()
    }
  }, [sessionReady])

  // Brief gate: once the session is ready, hold off rendering codec
  // consumers (today: chat-view via useCodec) until the real dek.content
  // codec is built. derive is sub-millisecond per the spike, so this is
  // ~one RAF on cold start. Pre-auth routes (login/register) hit
  // !sessionReady and render freely.
  //
  // Exempt an in-flight account-recovery sweep: /recover runs its own
  // coldStart mid-flow, which flips sessionReady true before the codec is
  // built. Without this exemption the gate would unmount the whole outlet
  // (including /recover) and remount it once the codec lands — orphaning the
  // in-progress sweep's UI on a dead component instance. /recover doesn't
  // consume the codec, so rendering through is safe; the user navigates to a
  // codec-consuming route (/chat) only after the sweep completes.
  if (sessionReady && !codec && !isRecoveryInFlight()) return null

  return <>{children}</>
}
