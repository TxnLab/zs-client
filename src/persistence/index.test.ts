import 'fake-indexeddb/auto'
import { base64 } from '@scure/base'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resolveTool, thoughtDurationMs, thoughtLabel } from '../chat/tool-vocabulary'
import {
  clearAll,
  conversationAAD,
  createAgeCodec,
  deleteTicket,
  getAllConversationRecords,
  getAllMessageRecords,
  hydrate,
  identityCodec,
  loadAllMessages,
  loadMessagesForConversation,
  loadNonTerminalTickets,
  messageAAD,
  persistConversation,
  persistForkedConversation,
  persistMessage,
  putConversationRecord,
  putMessageRecord,
  setActiveCredentialId,
  type Conversation,
  type Message,
  type MessageModelAttribution,
  type MessageRecord,
  type PersistedTicket,
} from './index.ts'
// Only the legacy rows the reconciler drains live in this store, so the
// facade no longer exports a writer for it.
import { putTicketRecord } from './idb.ts'
import { deriveAgeIdentityFromRootKey } from '../auth/age-identity.ts'

setActiveCredentialId('test-credential')

// Deterministic rootKey → derived AGE identity, mirroring age-codec.test.ts.
// The fork re-encrypt round-trip must run under the REAL AAD-binding codec
// (identityCodec ignores AAD), so this suite builds one.
const FORK_ROOT_KEY = new Uint8Array(Array.from({ length: 32 }, (_, i) => (i * 7 + 0x11) & 0xff))
async function realCodec() {
  return createAgeCodec(deriveAgeIdentityFromRootKey(FORK_ROOT_KEY, 'dek.content'))
}
import {
  extractTextContent,
  type ImageItem,
  type ZsToolCallItem,
  type ResponseItem,
  type TextItem,
} from '../state/conversation/response-item.ts'

function mkConversation(id = 'c1'): Conversation {
  return {
    id,
    createdAt: '2026-04-21T00:00:00.000Z',
    updatedAt: '2026-04-21T00:00:05.000Z',
    dirty: false,
    title: 'Hello',
    systemPrompt: 'You are helpful.',
    developerContext: '',
    pinnedAt: null,
    streamingMessageId: null,
    onDevicePhase: null,
    reserveConfirmedAt: null,
    compactionInProgress: false,
    completedSinceLastView: false,
  }
}

function mkMessage(
  id: string,
  createdAt: string,
  content: string,
  extra: Partial<Message> = {},
): Message {
  const textItem: TextItem = {
    type: 'text',
    id: `${id}-text`,
    text: content,
    annotations: [],
  }
  return {
    id,
    conversationId: 'c1',
    role: 'user',
    createdAt,
    terminalReason: null,
    dirty: false,
    items: [textItem] as ResponseItem[],
    microUsdcCharged: null,
    cachedInputCount: null,
    proxyCost: null,
    model: null,
    usageTokens: null,
    contextTokens: null,
    contextWindow: null,
    incompleteReason: null,
    compactedOut: false,
    compactionAnchor: false,
    ...extra,
  }
}

function mkTicket(ticketId = 't1', extra: Partial<PersistedTicket> = {}): PersistedTicket {
  return {
    ticketId,
    algorandTxId: 'TX_OPEN_1',
    operatorId: '7',
    maxPrice: '500000',
    expiresAt: 1_900_000_000,
    payer: 'PAYER_ADDR',
    localStatus: 'open',
    conversationId: 'c1',
    messageId: 'm1',
    createdAt: '2026-05-28T00:00:00.000Z',
    updatedAt: '2026-05-28T00:00:00.000Z',
    ...extra,
  }
}

describe('persistence facade', () => {
  beforeEach(async () => {
    await clearAll()
  })

  it('hydrate on empty DB returns empty arrays and null pointer', async () => {
    const codec = identityCodec()
    const result = await hydrate(codec)
    expect(result).toEqual({
      conversations: [],
      messages: [],
      currentConversationId: null,
    })
  })

  it('round-trips a conversation developerContext through encrypt/decrypt', async () => {
    const codec = identityCodec()
    const seed = 'The current date is Friday, May 8, 2026 (UTC).'
    await persistConversation(codec, { ...mkConversation('c1'), developerContext: seed })
    const result = await hydrate(codec)
    expect(result.conversations).toHaveLength(1)
    expect(result.conversations[0].developerContext).toBe(seed)
  })

  it('round-trips a conversation pinnedAt through encrypt/decrypt', async () => {
    const codec = identityCodec()
    const pinnedAt = '2026-04-25T12:00:00.000Z'
    await persistConversation(codec, { ...mkConversation('c1'), pinnedAt })
    const result = await hydrate(codec)
    expect(result.conversations).toHaveLength(1)
    expect(result.conversations[0].pinnedAt).toBe(pinnedAt)
  })

  describe('the connectors on for a chat', () => {
    afterEach(() => vi.unstubAllEnvs())
    const plaintext = async () =>
      new TextDecoder().decode((await getAllConversationRecords())[0].encrypted as Uint8Array)

    it('round-trips through the priv blob, surviving a reload', async () => {
      vi.stubEnv('VITE_ZS_CONNECTORS', '1')
      const codec = identityCodec()
      await persistConversation(codec, {
        ...mkConversation('c1'),
        activeConnectors: ['linear', 'folder'],
      })
      const result = await hydrate(codec)
      expect(result.conversations[0].activeConnectors).toEqual(['linear', 'folder'])
    })

    // Every chat that never used connectors keeps the plaintext it had.
    it('is left out of the blob when none are on', async () => {
      vi.stubEnv('VITE_ZS_CONNECTORS', '1')
      const codec = identityCodec()
      await persistConversation(codec, { ...mkConversation('c1'), activeConnectors: [] })
      expect(await plaintext()).not.toContain('activeConnectors')
      await persistConversation(codec, mkConversation('c1'))
      expect(await plaintext()).not.toContain('activeConnectors')
      expect((await hydrate(codec)).conversations[0]).not.toHaveProperty('activeConnectors')
    })

    it('drops ids this build does not know', async () => {
      vi.stubEnv('VITE_ZS_CONNECTORS', '1')
      const codec = identityCodec()
      const priv = JSON.stringify({
        title: 'x',
        systemPrompt: '',
        activeConnectors: ['linear', 'dropbox', 7, 'folder'],
      })
      await putConversationRecord({
        id: 'c1',
        createdAt: '2026-04-21T00:00:00.000Z',
        updatedAt: '2026-04-21T00:00:05.000Z',
        dirty: false,
        encrypted: await codec.encrypt(priv, conversationAAD('c1')),
      })
      expect((await hydrate(codec)).conversations[0].activeConnectors).toEqual(['linear', 'folder'])
    })

    // The local folder's id before it was renamed `folder`: a chat from then
    // comes back with the folder off (the user switches it on again), never
    // on under an id nothing serves.
    it('drops the local folder under its old `notes` id', async () => {
      vi.stubEnv('VITE_ZS_CONNECTORS', '1')
      const codec = identityCodec()
      const priv = JSON.stringify({
        title: 'x',
        systemPrompt: '',
        activeConnectors: ['linear', 'notes'],
        trustedConnectors: ['notes'],
      })
      await putConversationRecord({
        id: 'c1',
        createdAt: '2026-04-21T00:00:00.000Z',
        updatedAt: '2026-04-21T00:00:05.000Z',
        dirty: false,
        encrypted: await codec.encrypt(priv, conversationAAD('c1')),
      })
      const read = (await hydrate(codec)).conversations[0]
      expect(read.activeConnectors).toEqual(['linear'])
      expect(read).not.toHaveProperty('trustedConnectors')
    })

    // A build without connectors reads none, so whatever it rewrites comes
    // back with connectors off — never on.
    it('is ignored by a build without connectors', async () => {
      vi.stubEnv('VITE_ZS_CONNECTORS', '1')
      const codec = identityCodec()
      await persistConversation(codec, { ...mkConversation('c1'), activeConnectors: ['linear'] })
      vi.stubEnv('VITE_ZS_CONNECTORS', '')
      const read = (await hydrate(codec)).conversations[0]
      expect(read.activeConnectors).toBeUndefined()
      await persistConversation(codec, read)
      vi.stubEnv('VITE_ZS_CONNECTORS', '1')
      expect((await hydrate(codec)).conversations[0].activeConnectors).toBeUndefined()
    })
  })

  describe('the connectors a chat always allows', () => {
    afterEach(() => vi.unstubAllEnvs())
    const plaintext = async () =>
      new TextDecoder().decode((await getAllConversationRecords())[0].encrypted as Uint8Array)

    it('round-trips through the priv blob, and is left out when there are none', async () => {
      vi.stubEnv('VITE_ZS_CONNECTORS', '1')
      const codec = identityCodec()
      await persistConversation(codec, { ...mkConversation('c1'), trustedConnectors: ['notion'] })
      expect((await hydrate(codec)).conversations[0].trustedConnectors).toEqual(['notion'])
      await persistConversation(codec, { ...mkConversation('c1'), trustedConnectors: [] })
      expect(await plaintext()).not.toContain('trustedConnectors')
      expect((await hydrate(codec)).conversations[0]).not.toHaveProperty('trustedConnectors')
    })

    // Fails toward asking: a build that can't read the trust drops it.
    it('is dropped by a build without connectors', async () => {
      vi.stubEnv('VITE_ZS_CONNECTORS', '1')
      const codec = identityCodec()
      await persistConversation(codec, { ...mkConversation('c1'), trustedConnectors: ['linear'] })
      vi.stubEnv('VITE_ZS_CONNECTORS', '')
      expect((await hydrate(codec)).conversations[0].trustedConnectors).toBeUndefined()
    })
  })

  it('legacy priv blob without pinnedAt hydrates as null', async () => {
    // The omit-when-unpinned encode means legacy / unpinned records carry
    // no pinnedAt key; the decoder must read-tolerate it as null.
    const codec = identityCodec()
    const legacyPriv = JSON.stringify({ title: 'Legacy', systemPrompt: '' })
    const encrypted = await codec.encrypt(legacyPriv, conversationAAD('legacy'))
    await putConversationRecord({
      id: 'legacy',
      createdAt: '2026-04-21T00:00:00.000Z',
      updatedAt: '2026-04-21T00:00:05.000Z',
      dirty: false,
      encrypted,
    })
    const result = await hydrate(codec)
    expect(result.conversations[0].pinnedAt).toBeNull()
  })

  it('legacy priv blob without developerContext hydrates as empty string', async () => {
    // Synthesize a pre-feature record: the priv JSON has only the legacy
    // {title, systemPrompt} keys. The decoder must read-tolerate the
    // missing field and surface it as ''. No DB_VERSION bump.
    const codec = identityCodec()
    const legacyPriv = JSON.stringify({ title: 'Legacy', systemPrompt: '' })
    const encrypted = await codec.encrypt(legacyPriv, conversationAAD('legacy'))
    await putConversationRecord({
      id: 'legacy',
      createdAt: '2026-04-21T00:00:00.000Z',
      updatedAt: '2026-04-21T00:00:05.000Z',
      dirty: false,
      encrypted,
    })
    const result = await hydrate(codec)
    expect(result.conversations).toHaveLength(1)
    expect(result.conversations[0]).toMatchObject({
      id: 'legacy',
      title: 'Legacy',
      developerContext: '',
    })
  })

  it('round-trips one conversation but does not eager-load its messages', async () => {
    // Hydration loads decrypted
    // conversation pubs/titles only; messages load on demand via
    // route-driven `switchConversation` once /chat/$id mounts.
    const codec = identityCodec()
    const conv = mkConversation()
    await persistConversation(codec, conv)
    await persistMessage(codec, mkMessage('m1', '2026-04-21T00:00:01.000Z', 'hi'))
    await persistMessage(
      codec,
      mkMessage('m2', '2026-04-21T00:00:02.000Z', 'there', {
        role: 'assistant',
        terminalReason: 'completed-clean',
      }),
    )
    await persistMessage(codec, mkMessage('m3', '2026-04-21T00:00:03.000Z', 'third'))

    const result = await hydrate(codec)
    expect(result.currentConversationId).toBeNull()
    expect(result.conversations).toHaveLength(1)
    expect(result.conversations[0]).toMatchObject({
      id: 'c1',
      title: 'Hello',
      systemPrompt: 'You are helpful.',
    })
    expect(result.messages).toEqual([])
    void extractTextContent
  })

  it('returns all conversations sorted by updatedAt desc but no messages', async () => {
    const codec = identityCodec()
    await persistConversation(codec, {
      ...mkConversation('a'),
      title: 'A',
      updatedAt: '2026-04-20T00:00:00.000Z',
    })
    await persistConversation(codec, {
      ...mkConversation('b'),
      title: 'B',
      updatedAt: '2026-04-22T00:00:00.000Z',
    })
    await persistConversation(codec, {
      ...mkConversation('c'),
      title: 'C',
      updatedAt: '2026-04-21T00:00:00.000Z',
    })
    await persistMessage(codec, {
      ...mkMessage('ma', '2026-04-20T00:00:01.000Z', 'hello-a'),
      conversationId: 'a',
    })
    await persistMessage(codec, {
      ...mkMessage('mb', '2026-04-22T00:00:01.000Z', 'hello-b'),
      conversationId: 'b',
    })
    await persistMessage(codec, {
      ...mkMessage('mc', '2026-04-21T00:00:01.000Z', 'hello-c'),
      conversationId: 'c',
    })

    const result = await hydrate(codec)
    expect(result.currentConversationId).toBeNull()
    expect(result.conversations.map((c) => c.id)).toEqual(['b', 'c', 'a'])
    expect(result.conversations.map((c) => c.title)).toEqual(['B', 'C', 'A'])
    expect(result.messages).toEqual([])
  })

  it('round-trips a ZsToolCallItem inside the items[] union', async () => {
    const codec = identityCodec()
    const conv = mkConversation()
    await persistConversation(codec, conv)
    const zsItem: ZsToolCallItem = {
      type: 'zs_tool_call',
      id: 'hytc_abc',
      callId: 'call_xyz',
      tool: 'zs_web_search',
      status: 'completed',
    }
    const text: TextItem = {
      type: 'text',
      id: 't0',
      text: 'sources:',
      annotations: [],
    }
    const msg: Message = {
      id: 'm-legacy',
      conversationId: 'c1',
      role: 'assistant',
      createdAt: '2026-04-21T00:00:01.000Z',
      terminalReason: 'completed-clean',
      dirty: false,
      items: [text, zsItem] as ResponseItem[],
      microUsdcCharged: null,
      cachedInputCount: null,
      proxyCost: null,
      model: null,
      usageTokens: null,
      contextTokens: null,
      contextWindow: null,
      incompleteReason: null,
      compactedOut: false,
      compactionAnchor: false,
    }
    await persistMessage(codec, msg)

    // Hydration no longer eager-loads messages — load them on demand
    // via the same path the route-driven switchConversation uses.
    const messages = await loadMessagesForConversation(codec, 'c1')
    expect(messages).toHaveLength(1)
    const round = messages[0]
    expect(round.items).toHaveLength(2)
    expect(round.items[1]).toEqual(zsItem)
  })

  it('upgrades a legacy hayai_tool_call item to zs_tool_call on read — read-tolerance', async () => {
    // Pre-7.0 (hayai → zs rename) rows persisted the image-tool status marker
    // with discriminant `hayai_tool_call`. decryptMessage upgrades it to
    // `zs_tool_call` on load so legacy conversations keep matching the renderer
    // / state selectors, which now only recognize the new name.
    const codec = identityCodec()
    await persistConversation(codec, mkConversation('c1'))
    // Legacy shape: cast past the current union, which no longer includes the
    // old discriminant, to write the on-disk string a pre-rename build produced.
    const legacyItem = {
      type: 'hayai_tool_call',
      id: 'hytc_legacy',
      callId: 'call_legacy',
      tool: 'zs_web_search',
      status: 'completed',
    } as unknown as ResponseItem
    const msg: Message = {
      id: 'm-legacy-tool',
      conversationId: 'c1',
      role: 'assistant',
      createdAt: '2026-04-21T00:00:01.000Z',
      terminalReason: 'completed-clean',
      dirty: false,
      items: [legacyItem],
      microUsdcCharged: null,
      cachedInputCount: null,
      proxyCost: null,
      model: null,
      usageTokens: null,
      contextTokens: null,
      contextWindow: null,
      incompleteReason: null,
      compactedOut: false,
      compactionAnchor: false,
    }
    await persistMessage(codec, msg)

    const messages = await loadMessagesForConversation(codec, 'c1')
    expect(messages).toHaveLength(1)
    expect(messages[0].items[0]).toEqual({
      type: 'zs_tool_call',
      id: 'hytc_legacy',
      callId: 'call_legacy',
      tool: 'zs_web_search',
      status: 'completed',
    })
  })

  // --- In-loop image preview strip. `ZsToolCallItem.preview` is the
  // streaming latent render; it is never cleared by the reducer and used to ride
  // into the priv blob verbatim, roughly doubling an image turn's ciphertext for
  // a value nothing reads back after a reload.
  describe('in-loop image preview strip', () => {
    const PREVIEW_DATA_URL = 'data:image/jpeg;base64,LATENTPREVIEWBYTES'

    function mkImageRound(status: ZsToolCallItem['status']): ResponseItem[] {
      const call: ZsToolCallItem = {
        type: 'zs_tool_call',
        id: 'hytc_img',
        callId: 'call_img',
        tool: 'zs_image_generation',
        status,
        progress: { value: 18, max: 20, node: 'KSampler' },
        preview: { dataUrl: PREVIEW_DATA_URL },
        // `zsToolCallStatusChanged` seats `action` for ANY tool and spreads
        // the item forward, so a preview-bearing round can carry both keys. The
        // strip branch must drop `preview` and nothing else.
        action: { type: 'search', query: 'a calico cat' },
      }
      const image: ImageItem = {
        type: 'image',
        id: 'img_final',
        mime: 'image/png',
        dataUrl: 'data:image/png;base64,FINALIMAGEBYTES',
        source: 'generated',
      }
      return [call, image]
    }

    // `dirty: true` is deliberate and load-bearing: `mkMessage`'s default is
    // false, but every assistant write the app actually makes goes through
    // `encryptMessage` with dirty set (the mirror's push flag). A strip that
    // skipped dirty records would be a total no-op in production, so the fixtures
    // have to carry the shape production writes.
    function mkImageMessage(id: string, status: ZsToolCallItem['status']): Message {
      return mkMessage(id, '2026-08-31T00:00:01.000Z', '', {
        role: 'assistant',
        terminalReason: 'completed-clean',
        dirty: true,
        items: mkImageRound(status),
      })
    }

    // Realistic shape: `zsToolCallStatusChanged` spreads the item forward
    // across the in_progress -> completed flip, so the record persisted at
    // streamTerminated carries a COMPLETED call that still holds the preview.
    it('drops preview from a completed image round but keeps progress and the image', async () => {
      const codec = identityCodec()
      await persistConversation(codec, mkConversation('c1'))
      // The store hands `persistMessage` live state, which immer auto-freezes —
      // an in-place strip would throw here (or silently blank the streaming
      // preview mid-turn). Freezing the fixture pins the helper as pure.
      const source = mkImageMessage('m-img-done', 'completed')
      Object.freeze(source.items)
      source.items.forEach(Object.freeze)
      await persistMessage(codec, source)
      expect((source.items[0] as ZsToolCallItem).preview).toEqual({ dataUrl: PREVIEW_DATA_URL })

      const msgs = await loadMessagesForConversation(codec, 'c1')
      expect(msgs).toHaveLength(1)
      const [call, image] = msgs[0].items
      expect(call).not.toHaveProperty('preview')
      // Source minus exactly one key — an enumerated literal would not notice the
      // strip branch quietly eating `action` or any field added later.
      const { preview: _dropped, ...expected } = mkImageRound('completed')[0] as ZsToolCallItem
      expect(call).toEqual(expected)
      expect(image).toEqual({
        type: 'image',
        id: 'img_final',
        mime: 'image/png',
        dataUrl: 'data:image/png;base64,FINALIMAGEBYTES',
        source: 'generated',
      })
    })

    // An aborted mid-round record persists with status 'in_progress' and NO final
    // ImageItem — so the preview is the turn's only image payload, the worst byte
    // case the strip exists to prevent. The write strip must not be status-gated.
    it('never writes the preview of an aborted in_progress round', async () => {
      const codec = identityCodec()
      await persistConversation(codec, mkConversation('c1'))
      // Not yet terminal and still dirty — the shape a mid-stream / checkpoint
      // write carries. The strip must not be gated on either.
      const aborted = mkMessage('m-img-aborted', '2026-08-31T00:00:01.000Z', '', {
        role: 'assistant',
        terminalReason: null,
        dirty: true,
        items: [mkImageRound('in_progress')[0]],
      })
      await persistMessage(codec, aborted)

      const msgs = await loadMessagesForConversation(codec, 'c1')
      expect(msgs[0].items[0]).not.toHaveProperty('preview')
      expect((msgs[0].items[0] as ZsToolCallItem).status).toBe('in_progress')
      // Bytes, not just shape — the read strip would mask a write-side regression.
      const rec = (await getAllMessageRecords()).find((r) => r.id === 'm-img-aborted')!
      const plaintext = await codec.decrypt(rec.encrypted, messageAAD('c1', 'm-img-aborted'))
      expect(plaintext).not.toContain(PREVIEW_DATA_URL)
    })

    // The point of the change is the bytes on disk, not the shape in memory: a
    // read-only strip would pass the two tests above while still writing the
    // data URL into every record. Assert against the sealed payload itself.
    it('never writes the preview data URL into the priv blob', async () => {
      const codec = identityCodec()
      await persistConversation(codec, mkConversation('c1'))
      await persistMessage(codec, mkImageMessage('m-img-bytes', 'completed'))

      const records = await getAllMessageRecords()
      const rec = records.find((r) => r.id === 'm-img-bytes')!
      const plaintext = await codec.decrypt(rec.encrypted, messageAAD('c1', 'm-img-bytes'))
      expect(plaintext).not.toContain(PREVIEW_DATA_URL)
      expect(plaintext).not.toContain('"preview"')
      // The final image and the progress block are still in there — the strip is
      // surgical, not a blanket drop of the tool-call item's optional fields.
      expect(plaintext).toContain('FINALIMAGEBYTES')
      expect(plaintext).toContain('"progress"')
      // Key order on the STRIPPED branch. `toEqual` is order-blind and every other
      // byte assertion here is `toContain`, so this is the only thing pinning that
      // the strip does not re-serialize the item. It matters because this rider
      // ships ahead of the codec flip specifically to bound how many records
      // re-seal and re-push.
      const { preview: _gone, ...expectedItem } = mkImageRound('completed')[0] as ZsToolCallItem
      const sealedItems = (JSON.parse(plaintext) as { items: ResponseItem[] }).items
      expect(JSON.stringify(sealedItems[0])).toBe(JSON.stringify(expectedItem))

      // …and again with dirty:false, so the fixtures do not partition by the
      // mirror flag and leave a `dirty`-gated strip indistinguishable.
      await persistMessage(codec, { ...mkImageMessage('m-img-clean', 'completed'), dirty: false })
      const clean = (await getAllMessageRecords()).find((r) => r.id === 'm-img-clean')!
      expect(await codec.decrypt(clean.encrypted, messageAAD('c1', 'm-img-clean'))).not.toContain(
        PREVIEW_DATA_URL,
      )
    })

    it('sheds preview from a legacy zs_tool_call row on read — read-tolerance', async () => {
      const codec = identityCodec()
      await persistConversation(codec, mkConversation('c1'))
      // Hand-write the on-disk shape a pre-strip build produced.
      const priv = {
        items: mkImageRound('completed'),
        microUsdcCharged: null,
        cachedInputCount: null,
        proxyCost: null,
      }
      const encrypted = await codec.encrypt(JSON.stringify(priv), messageAAD('c1', 'm-legacy-prev'))
      const record: MessageRecord = {
        id: 'm-legacy-prev',
        conversationId: 'c1',
        role: 'assistant',
        createdAt: '2026-08-31T00:00:01.000Z',
        terminalReason: 'completed-clean',
        dirty: false,
        encrypted,
      }
      await putMessageRecord(record)

      const msgs = await loadMessagesForConversation(codec, 'c1')
      expect(msgs).toHaveLength(1)
      expect(msgs[0].items[0]).not.toHaveProperty('preview')
      expect((msgs[0].items[0] as ZsToolCallItem).progress).toEqual({
        value: 18,
        max: 20,
        node: 'KSampler',
      })
      // The read is NON-DESTRUCTIVE: it sheds the blob in memory only. Eagerly
      // re-sealing here would turn every load — and `loadAllMessages`, which
      // builds the body-search index over the whole archive — into a rewrite
      // storm that re-pushes the archive through the mirror. Disk sheds on the
      // next persistMessage, not on read.
      const stillOnDisk = (await getAllMessageRecords()).find((r) => r.id === 'm-legacy-prev')!
      expect(
        await codec.decrypt(stillOnDisk.encrypted, messageAAD('c1', 'm-legacy-prev')),
      ).toContain(PREVIEW_DATA_URL)
    })

    it('sheds preview from a pre-rename hayai_tool_call row — upgrade runs before the strip', async () => {
      const codec = identityCodec()
      await persistConversation(codec, mkConversation('c1'))
      const legacyItem = {
        type: 'hayai_tool_call',
        id: 'hytc_old',
        callId: 'call_old',
        tool: 'zs_image_generation',
        status: 'completed',
        preview: { dataUrl: PREVIEW_DATA_URL },
      } as unknown as ResponseItem
      const priv = { items: [legacyItem] as ResponseItem[] }
      const encrypted = await codec.encrypt(JSON.stringify(priv), messageAAD('c1', 'm-legacy-old'))
      await putMessageRecord({
        id: 'm-legacy-old',
        conversationId: 'c1',
        role: 'assistant',
        createdAt: '2026-08-31T00:00:02.000Z',
        terminalReason: 'completed-clean',
        dirty: false,
        encrypted,
      })

      const msgs = await loadMessagesForConversation(codec, 'c1')
      expect(msgs[0].items[0]).toEqual({
        type: 'zs_tool_call',
        id: 'hytc_old',
        callId: 'call_old',
        tool: 'zs_image_generation',
        status: 'completed',
      })
    })

    // The write strip and the read strip go through the same helper, so a
    // shape-level assertion on a round-tripped message cannot tell which side did
    // the work. These pin the READ side alone: hand-written records that never
    // pass through encryptMessage, the same shape a peer on an older build pushes
    // into the mirror or a pre-strip row already sitting in IDB.
    async function putRawItems(
      id: string,
      items: unknown[],
      dirty = false,
      terminalReason: Message['terminalReason'] = 'completed-clean',
      createdAt = '2026-08-31T00:00:09.000Z',
      role: MessageRecord['role'] = 'assistant',
      model?: MessageModelAttribution,
    ): Promise<void> {
      const codec = identityCodec()
      const encrypted = await codec.encrypt(JSON.stringify({ items }), messageAAD('c1', id))
      await putMessageRecord({
        id,
        conversationId: 'c1',
        role,
        createdAt,
        terminalReason,
        dirty,
        encrypted,
        ...(model ? { model } : {}),
      })
    }

    it('sheds preview from a legacy in_progress row on read — read side, unmasked', async () => {
      const codec = identityCodec()
      await persistConversation(codec, mkConversation('c1'))
      // Non-terminal record, matching the write-side aborted fixture: the pub
      // fields have to carry the aborted shape too, not just the item's status.
      await putRawItems('m-raw-inprogress', [mkImageRound('in_progress')[0]], true, null)

      const msgs = await loadMessagesForConversation(codec, 'c1')
      expect(msgs).toHaveLength(1)
      expect(msgs[0].items[0]).not.toHaveProperty('preview')
      expect((msgs[0].items[0] as ZsToolCallItem).status).toBe('in_progress')
    })

    // Placement check: the strip lives in `decryptMessage`, so it covers every
    // read path — including `loadAllMessages`, the whole-archive read that feeds
    // the in-memory body-search index. Moving it into `loadMessagesForConversation`
    // would leave preview blobs sitting in the search index for the session.
    it('sheds preview on the whole-archive read path too', async () => {
      const codec = identityCodec()
      await persistConversation(codec, mkConversation('c1'))
      await putRawItems('m-raw-archive', [mkImageRound('completed')[0]])

      const all = await loadAllMessages(codec)
      expect(all).toHaveLength(1)
      expect(all[0].items[0]).not.toHaveProperty('preview')
    })

    // Read-path counterpart to the write-path position/tool test. Read fixtures
    // were otherwise all single-item and dirty:false — a legacy multi-round row
    // arrives from the mirror (pull.ts writes a peer record verbatim, never via
    // encryptMessage) and can be dirty:true.
    it('sheds every preview on a multi-round legacy row, dirty or not', async () => {
      const codec = identityCodec()
      await persistConversation(codec, mkConversation('c1'))
      const [genCall] = mkImageRound('completed')
      await putRawItems(
        'm-raw-multi',
        [
          { type: 'text', id: 't-pre', text: 'Making it…', annotations: [] },
          genCall,
          { ...(genCall as ZsToolCallItem), id: 'hytc_b', tool: 'zs_image_edit' },
        ],
        true,
      )

      const msgs = await loadMessagesForConversation(codec, 'c1')
      expect(msgs[0].items[1]).not.toHaveProperty('preview')
      expect(msgs[0].items[2]).not.toHaveProperty('preview')
    })

    // Keyed on the item, not on any pub field of the record. `status`, `tool`,
    // `dirty` and `terminalReason` are pinned elsewhere in this describe; `role`
    // is the last one, so state the contract rather than leave it to luck.
    it('strips regardless of the message role', async () => {
      const codec = identityCodec()
      await persistConversation(codec, mkConversation('c1'))
      await persistMessage(codec, {
        ...mkImageMessage('m-img-role', 'completed'),
        role: 'user',
      })

      const rec = (await getAllMessageRecords()).find((r) => r.id === 'm-img-role')!
      expect(await codec.decrypt(rec.encrypted, messageAAD('c1', 'm-img-role'))).not.toContain(
        PREVIEW_DATA_URL,
      )
    })

    // Scoped to the `zs_tool_call` DISCRIMINANT — not to the key name, and not to
    // a duck-typed `tool` field. The second item is the sharp one: a different
    // union member that happens to carry both `tool` and `preview`. Without it, a
    // discriminant check, `'tool' in item`, and an `image|text` deny-list are all
    // indistinguishable, and the next edit to this guard can silently pick a
    // different one.
    it('leaves a stray preview key on a non-tool-call item alone', async () => {
      const codec = identityCodec()
      await persistConversation(codec, mkConversation('c1'))
      await putRawItems('m-raw-stray', [
        { ...mkImageRound('completed')[1], preview: { dataUrl: PREVIEW_DATA_URL } },
        {
          type: 'tool_call',
          id: 'tc_stray',
          callId: 'call_stray',
          status: 'completed',
          name: 'something',
          arguments: '{}',
          tool: 'zs_image_generation',
          preview: { dataUrl: PREVIEW_DATA_URL },
        },
        // The sharpest one: an UNRECOGNIZED discriminant carrying every field a
        // `zs_tool_call` carries. `decryptMessage` parses raw JSON, so `type` is
        // whatever a peer or a future build wrote — not necessarily a member of
        // our union. Without this, the real discriminant check is indistinguishable
        // from a complete `text|image|reasoning|tool_call` deny-list, from a
        // `type.startsWith('zs_')` prefix, and from a duck-type on `callId` or
        // `status`. An item we do not recognize is not ours to rewrite.
        {
          type: 'zs_image_call',
          id: 'zic_future',
          callId: 'call_future',
          status: 'completed',
          tool: 'zs_image_generation',
          preview: { dataUrl: PREVIEW_DATA_URL },
        },
      ])

      const msgs = await loadMessagesForConversation(codec, 'c1')
      expect(msgs[0].items[0]).toHaveProperty('preview')
      expect(msgs[0].items[1]).toHaveProperty('preview')
      expect(msgs[0].items[2]).toHaveProperty('preview')
    })

    // Write-path mirror of the stray-preview test above. That one uses
    // `putRawItems`, so it pins the scoping on the READ seam only — the two seams
    // read as jointly covered purely because they share `stripItemPreview` today.
    // Inline the helper at one call site, or add a write-only fast path, and they
    // can diverge with nothing red.
    it('leaves a stray preview on a non-tool-call item alone when WRITING too', async () => {
      const codec = identityCodec()
      await persistConversation(codec, mkConversation('c1'))
      const strays = [
        { ...mkImageRound('completed')[1], preview: { dataUrl: PREVIEW_DATA_URL } },
        {
          type: 'tool_call',
          id: 'tc_stray_w',
          callId: 'call_stray_w',
          status: 'completed',
          name: 'something',
          arguments: '{}',
          tool: 'zs_image_generation',
          preview: { dataUrl: PREVIEW_DATA_URL },
        },
        {
          type: 'zs_image_call',
          id: 'zic_future_w',
          callId: 'call_future_w',
          status: 'completed',
          tool: 'zs_image_generation',
          preview: { dataUrl: PREVIEW_DATA_URL },
        },
      ] as unknown as ResponseItem[]
      await persistMessage(
        codec,
        mkMessage('m-stray-write', '2026-08-31T00:00:06.000Z', '', {
          role: 'assistant',
          terminalReason: 'completed-clean',
          dirty: true,
          items: strays,
        }),
      )

      const rec = (await getAllMessageRecords()).find((r) => r.id === 'm-stray-write')!
      const plaintext = await codec.decrypt(rec.encrypted, messageAAD('c1', 'm-stray-write'))
      // Both survive: neither item is a `zs_tool_call`, so neither is ours to strip.
      expect(plaintext.split(PREVIEW_DATA_URL)).toHaveLength(4)
    })

    // The comment claims the strip is "deliberately NOT gated on `tool`", and
    // `ZsToolCallItem.tool` is a free-form string. Every other preview fixture
    // uses a `zs_image*` tool, so a prefix narrowing would go unnoticed. Any
    // round that seats a partial frame must shed it, image-named or not.
    it('strips a preview from a tool call whose tool is not image-named', async () => {
      const codec = identityCodec()
      await persistConversation(codec, mkConversation('c1'))
      const oddball: ZsToolCallItem = {
        ...(mkImageRound('completed')[0] as ZsToolCallItem),
        id: 'hytc_odd',
        tool: 'zs_web_search',
      }
      await persistMessage(
        codec,
        mkMessage('m-odd-write', '2026-08-31T00:00:07.000Z', '', {
          role: 'assistant',
          terminalReason: 'completed-clean',
          dirty: true,
          items: [oddball],
        }),
      )
      await putRawItems('m-odd-read', [oddball])

      // Write seam: never reaches disk.
      const rec = (await getAllMessageRecords()).find((r) => r.id === 'm-odd-write')!
      expect(await codec.decrypt(rec.encrypted, messageAAD('c1', 'm-odd-write'))).not.toContain(
        PREVIEW_DATA_URL,
      )
      // Read seam: a legacy row carrying one sheds it.
      const msgs = await loadMessagesForConversation(codec, 'c1')
      const read = msgs.find((m) => m.id === 'm-odd-read')!
      expect(read.items[0]).not.toHaveProperty('preview')
    })

    // Cross-version round-trip: a peer on a NEWER build can write a zs_tool_call
    // carrying fields this build has no name for. The strip must remove `preview`
    // and preserve everything else — an allowlist rebuild would silently drop
    // them, and the stripped copy is what gets re-sealed on the next write.
    it('preserves unknown fields on a tool call while stripping preview', async () => {
      const codec = identityCodec()
      await persistConversation(codec, mkConversation('c1'))
      const source = {
        ...(mkImageRound('completed')[0] as ZsToolCallItem),
        futureField: 'from a newer build',
        anotherOne: { nested: true },
      }
      await putRawItems('m-raw-future', [source])

      const msgs = await loadMessagesForConversation(codec, 'c1')
      const { preview: _dropped, ...expected } = source
      expect(msgs[0].items[0]).toEqual(expected)
    })

    // Read-side strip is not scoped to rows predating the ship. A peer still on
    // an older build writes FRESH preview-bearing records into the mirror today,
    // so "new rows are clean because we strip on write" is false for them.
    it('strips on read for a row created after the ship date', async () => {
      const codec = identityCodec()
      await persistConversation(codec, mkConversation('c1'))
      await putRawItems(
        'm-raw-future-date',
        [mkImageRound('completed')[0]],
        false,
        'completed-clean',
        '2099-01-01T00:00:00.000Z',
      )

      const msgs = await loadMessagesForConversation(codec, 'c1')
      expect(msgs[0].items[0]).not.toHaveProperty('preview')
    })

    // Read counterpart to `strips regardless of the message role`. `putRawItems`
    // otherwise hardcodes an assistant role with no pub `model`, so item-keyed
    // stripping and a role- or model-gated strip agree on every read input. The
    // read seam exists for records this build did not shape, so its independence
    // from the pub fields has to be stated, not inferred.
    it('strips on read regardless of the record role or pub model', async () => {
      const codec = identityCodec()
      await persistConversation(codec, mkConversation('c1'))
      await putRawItems(
        'm-raw-pub',
        [mkImageRound('completed')[0]],
        false,
        'completed-clean',
        '2026-08-31T00:00:09.000Z',
        'user',
        { operatorId: 7n, modelId: 'glm-4.6' },
      )

      const msgs = await loadMessagesForConversation(codec, 'c1')
      expect(msgs[0].items[0]).not.toHaveProperty('preview')
    })

    // Clause ORDER in the guard is load-bearing, not cosmetic. `decryptMessage`
    // parses raw JSON, so `priv.items` can hold a non-object entry (a truncated
    // writer, a hand-edited mirror file). Testing `item.type` first short-circuits
    // on those; testing `'preview' in item` first throws `TypeError: Cannot use
    // 'in' operator`, which escapes decryptMessage and hits the per-record catch
    // in loadMessagesForConversation / loadAllMessages — silently dropping the
    // WHOLE turn from the thread and from the body-search index.
    it('survives non-object entries in items[] and still strips the tool call', async () => {
      const codec = identityCodec()
      await persistConversation(codec, mkConversation('c1'))
      // NB: a literal `null` entry is NOT covered — `decryptMessage`'s
      // pre-existing discriminant-upgrade line dereferences `.type` on every raw
      // entry and throws on null, independently of this strip. That fragility
      // predates this change; widening it is out of this rider's scope.
      await putRawItems('m-raw-scalar', ['a stray string', 42, mkImageRound('completed')[0]])

      const msgs = await loadMessagesForConversation(codec, 'c1')
      expect(msgs).toHaveLength(1)
      expect(msgs[0].items.slice(0, 2)).toEqual(['a stray string', 42])
      expect(msgs[0].items[2]).not.toHaveProperty('preview')
    })

    // The guard keys on key PRESENCE, not on the value's shape. The reducer only
    // ever seats `{ dataUrl: 'data:…' }`, so every shape below can only arrive
    // from a foreign or future writer — which is exactly what the read seam is
    // for. A value-shape narrowing ("only strip well-formed data: URLs") would
    // leave the others riding along forever.
    it.each([
      ['null', null],
      ['an empty object', {}],
      ['a bare string', 'data:image/jpeg;base64,AAAA'],
      ['a remote URL', { dataUrl: 'https://example.test/p.png' }],
    ])('sheds a preview key holding %s', async (label, value) => {
      const codec = identityCodec()
      await persistConversation(codec, mkConversation('c1'))
      const id = `m-raw-shape-${label.replace(/\s+/g, '-')}`
      await putRawItems(id, [
        { ...mkImageRound('completed')[0], preview: value } as unknown as ResponseItem,
      ])

      const msgs = await loadMessagesForConversation(codec, 'c1')
      expect(msgs.find((m) => m.id === id)!.items[0]).not.toHaveProperty('preview')
    })

    // Position- and tool-independence in one pass: a realistic turn opens with a
    // TextItem preamble, runs TWO preview-bearing rounds (generation, then an
    // edit — image-edit emits the same partial frames), and ends with the image.
    // A strip that only handled items[0], or only `zs_image_generation`, would
    // leave a data URL behind here.
    it('strips every preview-bearing round regardless of position or tool', async () => {
      const codec = identityCodec()
      await persistConversation(codec, mkConversation('c1'))
      const preamble: TextItem = { type: 'text', id: 't-pre', text: 'Making it…', annotations: [] }
      const [genCall, image] = mkImageRound('completed')
      const editCall: ZsToolCallItem = {
        ...(genCall as ZsToolCallItem),
        id: 'hytc_img2',
        callId: 'call_img2',
        tool: 'zs_image_edit',
      }
      await persistMessage(
        codec,
        mkMessage('m-img-multi', '2026-08-31T00:00:04.000Z', '', {
          role: 'assistant',
          terminalReason: 'completed-clean',
          dirty: true,
          items: [preamble, genCall, editCall, image],
        }),
      )

      const msgs = await loadMessagesForConversation(codec, 'c1')
      expect(msgs[0].items).toHaveLength(4)
      expect(msgs[0].items[1]).not.toHaveProperty('preview')
      expect(msgs[0].items[2]).not.toHaveProperty('preview')
      const rec = (await getAllMessageRecords()).find((r) => r.id === 'm-img-multi')!
      const plaintext = await codec.decrypt(rec.encrypted, messageAAD('c1', 'm-img-multi'))
      // Zero occurrences, not "the first one is gone".
      expect(plaintext.split(PREVIEW_DATA_URL)).toHaveLength(1)
      expect(plaintext).toContain('Making it…')
    })

    // The "nothing to strip" pass-through must return the tool-call item intact —
    // a web-search round carries `action` (query + sources) and no preview, and
    // is the shape that would silently lose fields if the branch rebuilt objects.
    it('passes a preview-less tool call through untouched', async () => {
      const codec = identityCodec()
      await persistConversation(codec, mkConversation('c1'))
      const search: ZsToolCallItem = {
        type: 'zs_tool_call',
        id: 'hytc_search',
        callId: 'call_search',
        tool: 'zs_web_search',
        status: 'completed',
        action: { type: 'search', query: 'latent preview', sources: [{ url: 'https://x.test/a' }] },
      }
      await persistMessage(
        codec,
        mkMessage('m-search', '2026-08-31T00:00:05.000Z', '', {
          role: 'assistant',
          terminalReason: 'completed-clean',
          items: [search],
        }),
      )

      const msgs = await loadMessagesForConversation(codec, 'c1')
      expect(msgs[0].items[0]).toEqual(search)
    })

    // The strip must be inert on the common path: a message with no in-loop image
    // round serializes byte-for-byte the same priv `items` as before the change.
    it('leaves a message with no image round byte-identical in its priv payload', async () => {
      const codec = identityCodec()
      await persistConversation(codec, mkConversation('c1'))
      // Includes a preview-LESS tool call: that item takes the pass-through
      // branch, and `toEqual` elsewhere is key-order blind, so this is the only
      // assertion pinning that the branch does not re-serialize it. Matters ahead
      // of the codec flip — a gratuitous re-order re-pushes every search turn.
      const msg = mkMessage('m-plain-bytes', '2026-08-31T00:00:03.000Z', 'no images here', {
        items: [
          { type: 'text', id: 't-plain', text: 'no images here', annotations: [] },
          {
            type: 'zs_tool_call',
            id: 'hytc_plain',
            callId: 'call_plain',
            tool: 'zs_web_search',
            status: 'completed',
            action: { type: 'search', query: 'anything' },
          },
        ] as ResponseItem[],
      })
      await persistMessage(codec, msg)

      const records = await getAllMessageRecords()
      const rec = records.find((r) => r.id === 'm-plain-bytes')!
      const plaintext = await codec.decrypt(rec.encrypted, messageAAD('c1', 'm-plain-bytes'))
      const priv = JSON.parse(plaintext) as { items: ResponseItem[] }
      expect(JSON.stringify(priv.items)).toBe(JSON.stringify(msg.items))
    })
  })

  it('round-trips per-turn model attribution on the pub side', async () => {
    const codec = identityCodec()
    await persistConversation(codec, mkConversation('c1'))
    const msg = mkMessage('m-attr', '2026-05-05T00:00:01.000Z', 'hello', {
      role: 'assistant',
      terminalReason: 'completed-clean',
      model: { operatorId: 7n, modelId: 'glm-4.6' },
    })
    await persistMessage(codec, msg)

    const messages = await loadMessagesForConversation(codec, 'c1')
    expect(messages).toHaveLength(1)
    expect(messages[0].model).toEqual({
      operatorId: 7n,
      modelId: 'glm-4.6',
    })
  })

  it('round-trips the notice marker (image-funds) through encrypt/decrypt', async () => {
    const codec = identityCodec()
    await persistConversation(codec, mkConversation('c1'))
    const msg = mkMessage('m-notice', '2026-05-05T00:00:01.000Z', 'Image generation needs funds.', {
      role: 'assistant',
      terminalReason: 'completed-clean',
      notice: 'image-funds',
    })
    await persistMessage(codec, msg)

    const messages = await loadMessagesForConversation(codec, 'c1')
    expect(messages).toHaveLength(1)
    expect(messages[0].notice).toBe('image-funds')
  })

  it('hydrates a legacy message (no notice key) with notice absent', async () => {
    const codec = identityCodec()
    await persistConversation(codec, mkConversation('c1'))
    await persistMessage(codec, mkMessage('m-plain', '2026-05-05T00:00:01.000Z', 'hi'))
    const messages = await loadMessagesForConversation(codec, 'c1')
    expect(messages[0].notice).toBeUndefined()
  })

  it('preserves nodeId in the model attribution round-trip', async () => {
    // Regression: decryptMessage used to reconstruct only { operatorId,
    // modelId }, dropping nodeId. A rehydrated multi-node-operator turn then
    // lost its node and the renderer's per-node availability check resolved to
    // the operator's first node, falsely tagging the turn "no longer
    // available" when a different node of the SAME operator still served it.
    const codec = identityCodec()
    await persistConversation(codec, mkConversation('c1'))
    const msg = mkMessage('m-attr-node', '2026-05-05T00:00:01.000Z', 'hello', {
      role: 'assistant',
      terminalReason: 'completed-clean',
      model: { operatorId: 2n, nodeId: 3n, modelId: 'anthropic/claude-opus-4.8' },
    })
    await persistMessage(codec, msg)

    const messages = await loadMessagesForConversation(codec, 'c1')
    expect(messages).toHaveLength(1)
    expect(messages[0].model).toEqual({
      operatorId: 2n,
      nodeId: 3n,
      modelId: 'anthropic/claude-opus-4.8',
    })
  })

  // A past turn's cost adds the fee of the rail it paid on, after a reload too.
  it('preserves the rail in the model attribution round-trip, and drops an unknown one', async () => {
    const codec = identityCodec()
    await persistConversation(codec, mkConversation('c1'))
    const at = (id: string, s: number, rail: unknown) =>
      mkMessage(id, `2026-05-05T00:00:0${s}.000Z`, 'hello', {
        role: 'assistant',
        terminalReason: 'completed-clean',
        model: { operatorId: 1n, nodeId: 2n, modelId: 'grok-4.7', rail } as never,
      })
    await persistMessage(codec, at('m-sol', 1, 'solana'))
    await persistMessage(codec, at('m-algo', 2, 'algorand'))
    await persistMessage(codec, at('m-eth', 3, 'ethereum'))

    const messages = await loadMessagesForConversation(codec, 'c1')
    expect(messages.map((m) => m.model?.rail)).toEqual(['solana', 'algorand', undefined])
    expect(messages[2].model).toEqual({ operatorId: 1n, nodeId: 2n, modelId: 'grok-4.7' })
  })

  it('hydrates legacy MessageRecord (no model field) as model: null — read-tolerance', async () => {
    const codec = identityCodec()
    await persistConversation(codec, mkConversation('c1'))
    const textItem: TextItem = {
      type: 'text',
      id: 'legacy-no-model-text',
      text: 'pre-amendment turn',
      annotations: [],
    }
    const priv = {
      items: [textItem] as ResponseItem[],
      microUsdcCharged: null,
      cachedInputCount: null,
      proxyCost: null,
    }
    const encrypted = await codec.encrypt(
      JSON.stringify(priv),
      messageAAD('c1', 'm-legacy-no-model'),
    )
    // Cast away the optional `model` to simulate the on-disk shape an
    // older client wrote — structured clone never sees the `model` key
    // at all.
    const record: MessageRecord = {
      id: 'm-legacy-no-model',
      conversationId: 'c1',
      role: 'assistant',
      createdAt: '2026-04-21T00:00:01.000Z',
      terminalReason: 'completed-clean',
      dirty: false,
      encrypted,
    }
    await putMessageRecord(record)

    const msgs = await loadMessagesForConversation(codec, 'c1')
    expect(msgs).toHaveLength(1)
    expect(msgs[0].model).toBeNull()
  })

  it('decrypts a legacy priv blob carrying microAlgosCharged into microUsdcCharged', async () => {
    const codec = identityCodec()
    await persistConversation(codec, mkConversation('c1'))
    const textItem: TextItem = {
      type: 'text',
      id: 'legacy-text',
      text: 'legacy charge',
      annotations: [],
    }
    const legacyPriv = {
      items: [textItem] as ResponseItem[],
      microAlgosCharged: 4500,
    }
    const encrypted = await codec.encrypt(JSON.stringify(legacyPriv), messageAAD('c1', 'm-legacy'))
    const record: MessageRecord = {
      id: 'm-legacy',
      conversationId: 'c1',
      role: 'assistant',
      createdAt: '2026-04-21T00:00:01.000Z',
      terminalReason: 'completed-clean',
      dirty: false,
      encrypted,
    }
    await putMessageRecord(record)

    const msgs = await loadMessagesForConversation(codec, 'c1')
    expect(msgs).toHaveLength(1)
    expect(msgs[0].microUsdcCharged).toBe(4500)
  })

  it('round-trips contextTokens + contextWindow alongside usageTokens through the priv blob', async () => {
    const codec = identityCodec()
    await persistConversation(codec, mkConversation('c1'))
    const msg = mkMessage('m-ctx', '2026-05-28T00:00:01.000Z', 'corgi.png', {
      role: 'assistant',
      terminalReason: 'completed-clean',
      usageTokens: 30_200,
      contextTokens: 5_200,
      contextWindow: 128_000,
    })
    await persistMessage(codec, msg)

    const msgs = await loadMessagesForConversation(codec, 'c1')
    expect(msgs).toHaveLength(1)
    expect(msgs[0].usageTokens).toBe(30_200)
    expect(msgs[0].contextTokens).toBe(5_200)
    expect(msgs[0].contextWindow).toBe(128_000)
  })

  it('hydrates a legacy MessageRecord with no contextTokens key as null — read-tolerance', async () => {
    const codec = identityCodec()
    await persistConversation(codec, mkConversation('c1'))
    const textItem: TextItem = {
      type: 'text',
      id: 'legacy-ctx-text',
      text: 'pre-field turn',
      annotations: [],
    }
    // Priv blob an older client wrote: carries usageTokens but no
    // contextTokens key at all (structured clone never sees it).
    const priv = {
      items: [textItem] as ResponseItem[],
      microUsdcCharged: null,
      cachedInputCount: null,
      proxyCost: null,
      usageTokens: 250,
    }
    const encrypted = await codec.encrypt(JSON.stringify(priv), messageAAD('c1', 'm-legacy-ctx'))
    const record: MessageRecord = {
      id: 'm-legacy-ctx',
      conversationId: 'c1',
      role: 'assistant',
      createdAt: '2026-04-21T00:00:01.000Z',
      terminalReason: 'completed-clean',
      dirty: false,
      encrypted,
    }
    await putMessageRecord(record)

    const msgs = await loadMessagesForConversation(codec, 'c1')
    expect(msgs).toHaveLength(1)
    expect(msgs[0].usageTokens).toBe(250)
    expect(msgs[0].contextTokens).toBeNull()
    // No contextWindow key in the legacy blob → hydrates null (read-tolerance).
    expect(msgs[0].contextWindow).toBeNull()
  })

  describe('loadMessagesForConversation', () => {
    it('returns messages sorted by createdAt ascending for a conversation', async () => {
      const codec = identityCodec()
      await persistConversation(codec, mkConversation('c1'))
      await persistMessage(codec, mkMessage('m2', '2026-04-21T00:00:02.000Z', 'two'))
      await persistMessage(codec, mkMessage('m1', '2026-04-21T00:00:01.000Z', 'one'))
      await persistMessage(codec, mkMessage('m3', '2026-04-21T00:00:03.000Z', 'three'))

      const msgs = await loadMessagesForConversation(codec, 'c1')
      expect(msgs.map((m) => m.id)).toEqual(['m1', 'm2', 'm3'])
      expect(msgs.map((m) => extractTextContent(m.items))).toEqual(['one', 'two', 'three'])
    })

    it('returns empty array for an unknown conversation id', async () => {
      const codec = identityCodec()
      const msgs = await loadMessagesForConversation(codec, 'nobody')
      expect(msgs).toEqual([])
    })
  })

  // The ticket-persistence facade wrappers are codec-free pass-throughs to
  // the v3 `tickets` store (idb.test.ts covers the store layer directly).
  // These exercise the index.ts seam the reconciler actually calls, on rows
  // seeded as turns before the SDK wrote them.
  describe('ticket persistence', () => {
    it('loadNonTerminalTickets returns empty array on a fresh DB', async () => {
      expect(await loadNonTerminalTickets()).toEqual([])
    })

    it('a legacy row round-trips through loadNonTerminalTickets', async () => {
      await putTicketRecord(mkTicket('t1'))
      const rows = await loadNonTerminalTickets()
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({
        ticketId: 't1',
        localStatus: 'open',
        payer: 'PAYER_ADDR',
        operatorId: '7',
      })
    })

    it('loadNonTerminalTickets returns both open and settle-pending rows', async () => {
      await putTicketRecord(mkTicket('t-open', { localStatus: 'open' }))
      await putTicketRecord(
        mkTicket('t-pending', {
          localStatus: 'settle-pending',
          amountCharged: '12345',
          receiptDigestB64: 'AAAA',
          ttftMs: '100',
          decodeMs: '900',
          inputTokens: '7',
          outputTokens: '13',
        }),
      )
      const rows = await loadNonTerminalTickets()
      expect(rows.map((r) => r.ticketId).sort()).toEqual(['t-open', 't-pending'])
    })

    it('deleteTicket removes a record from loadNonTerminalTickets', async () => {
      await putTicketRecord(mkTicket('t1'))
      await putTicketRecord(mkTicket('t2'))
      await deleteTicket('t1')
      const rows = await loadNonTerminalTickets()
      expect(rows.map((r) => r.ticketId)).toEqual(['t2'])
    })

    it('deleteTicket on an unknown id is a no-op', async () => {
      // The reconciler relies on this: a cross-tab double-delete (or a
      // delete of an already-terminal ticket) must not throw.
      await putTicketRecord(mkTicket('t1'))
      await expect(deleteTicket('does-not-exist')).resolves.toBeUndefined()
      expect(await loadNonTerminalTickets()).toHaveLength(1)
    })
  })

  describe('persistForkedConversation — re-encrypt under new ids', () => {
    it('writes the conversation + messages sealed under their new AAD', async () => {
      const codec = await realCodec()
      const conv = mkConversation('fork-1')
      conv.title = 'Weather in Tokyo'
      const m1 = mkMessage('fm1', '2026-04-20T00:00:01.000Z', 'hi', {
        conversationId: 'fork-1',
        role: 'user',
      })
      const m2 = mkMessage('fm2', '2026-04-20T00:00:02.000Z', 'yo', {
        conversationId: 'fork-1',
        role: 'assistant',
        terminalReason: 'completed-clean',
        microUsdcCharged: 99,
        usageTokens: 5,
        contextTokens: 4,
        contextWindow: 100,
      })

      await persistForkedConversation(codec, conv, [m1, m2])

      // Messages decrypt under their NEW ids' AAD (loadMessagesForConversation
      // derives messageAAD(fork-1, id) internally; a wrong-AAD seal would be
      // silently dropped by the per-record tolerance, so a full count proves
      // the seal is correct).
      const loaded = await loadMessagesForConversation(codec, 'fork-1')
      expect(loaded.map((m) => m.id)).toEqual(['fm1', 'fm2'])
      expect(loaded.map((m) => extractTextContent(m.items))).toEqual(['hi', 'yo'])
      expect(loaded.map((m) => m.createdAt)).toEqual([
        '2026-04-20T00:00:01.000Z',
        '2026-04-20T00:00:02.000Z',
      ])
      expect(loaded[1].microUsdcCharged).toBe(99)
      expect(loaded[1].usageTokens).toBe(5)
      expect(loaded[1].contextTokens).toBe(4)
      expect(loaded[1].contextWindow).toBe(100)

      // Conversation decrypts via hydrate (conversationAAD(fork-1)).
      const { conversations } = await hydrate(codec)
      const forked = conversations.find((c) => c.id === 'fork-1')
      expect(forked?.title).toBe('Weather in Tokyo')
      expect(forked?.pinnedAt).toBeNull()
    })

    it('strips the in-loop image preview from forked copies too', async () => {
      // Fork re-seals every copied message through encryptMessage. Forking in the
      // same session that generated the image carries a live, never-cleared
      // preview in state, so a strip pinned to persistMessage alone would write
      // the full data URL into the forked records.
      const codec = await realCodec()
      const call: ZsToolCallItem = {
        type: 'zs_tool_call',
        id: 'hytc_fork',
        callId: 'call_fork',
        tool: 'zs_image_generation',
        status: 'completed',
        preview: { dataUrl: 'data:image/jpeg;base64,FORKEDLATENT' },
      }
      const m = mkMessage('fm-img', '2026-04-20T00:00:01.000Z', '', {
        conversationId: 'fork-3',
        role: 'assistant',
        terminalReason: 'completed-clean',
        items: [call],
      })
      // TWO messages: a fork copies a whole prefix, so pinning one would not
      // notice a strip applied to only the first or last copied record.
      const m2 = mkMessage('fm-img-2', '2026-04-20T00:00:02.000Z', '', {
        conversationId: 'fork-3',
        role: 'assistant',
        terminalReason: 'completed-clean',
        items: [{ ...call, id: 'hytc_fork2', callId: 'call_fork2' }],
      })
      await persistForkedConversation(codec, mkConversation('fork-3'), [m, m2])

      const recs = await getAllMessageRecords()
      for (const id of ['fm-img', 'fm-img-2']) {
        const rec = recs.find((r) => r.id === id)!
        const plaintext = await codec.decrypt(rec.encrypted, messageAAD('fork-3', id))
        expect(plaintext).not.toContain('FORKEDLATENT')
      }
      expect(
        await codec.decrypt(
          recs.find((r) => r.id === 'fm-img')!.encrypted,
          messageAAD('fork-3', 'fm-img'),
        ),
      ).toContain('call_fork')
    })

    it('binds message AAD to the new ids — decrypt under a foreign AAD fails', async () => {
      const codec = await realCodec()
      const conv = mkConversation('fork-2')
      const m1 = mkMessage('fm-x', '2026-04-20T00:00:01.000Z', 'secret', {
        conversationId: 'fork-2',
      })
      await persistForkedConversation(codec, conv, [m1])

      const records = await getAllMessageRecords()
      const rec = records.find((r) => r.id === 'fm-x')!
      // Correct AAD decrypts…
      await expect(codec.decrypt(rec.encrypted, messageAAD('fork-2', 'fm-x'))).resolves.toContain(
        'secret',
      )
      // …a substituted conversationId in the AAD does not (substitution defense).
      await expect(
        codec.decrypt(rec.encrypted, messageAAD('some-other-conv', 'fm-x')),
      ).rejects.toThrow()
    })
  })
})

// Release N of the at-rest bytes migration:
// a record whose `encrypted` is
// raw AGE bytes must read on THIS build, so that rolling the deployed pointer
// back from the write flip does not strand a user's archive. Every one of
// these paths wraps its decrypt in a per-record catch that turns a failure
// into a `console.warn` and a missing row, so a regression here is silent —
// the sidebar is simply empty.
describe('legacy string-shaped ciphertext records', () => {
  beforeEach(async () => {
    await clearAll()
  })

  // The string is the real codec's own output re-encoded, not a synthetic
  // fixture: this is exactly what every build before the flip stored.
  // Without the assertions the helper can be neutered to return the bytes
  // unchanged and the whole legacy-shape suite stays green — re-testing the
  // native path under a name that claims otherwise.
  async function toLegacyString(encrypted: string | Uint8Array): Promise<string> {
    expect(ArrayBuffer.isView(encrypted)).toBe(true)
    const text = base64.encode(encrypted as Uint8Array)
    expect(typeof text).toBe('string')
    return text
  }

  it('hydrate reads a string-shaped conversation record', async () => {
    const codec = await realCodec()
    await persistConversation(codec, { ...mkConversation('c1'), title: 'String shaped' })
    const [rec] = await getAllConversationRecords()
    // The write flip: a fresh persist stores the ciphertext unencoded.
    expect(ArrayBuffer.isView(rec.encrypted)).toBe(true)

    await putConversationRecord({ ...rec, encrypted: await toLegacyString(rec.encrypted) })
    const result = await hydrate(codec)
    expect(result.conversations).toHaveLength(1)
    expect(result.conversations[0].title).toBe('String shaped')
  })

  it('loadMessagesForConversation reads a string-shaped message record', async () => {
    const codec = await realCodec()
    await persistMessage(codec, mkMessage('m1', '2026-04-21T00:00:01.000Z', 'byte payload'))
    const [rec] = await getAllMessageRecords()
    await putMessageRecord({ ...rec, encrypted: await toLegacyString(rec.encrypted) })

    const messages = await loadMessagesForConversation(codec, 'c1')
    expect(messages).toHaveLength(1)
    expect(extractTextContent(messages[0].items)).toContain('byte payload')
  })

  it('loadAllMessages reads a string-shaped message record', async () => {
    const codec = await realCodec()
    await persistMessage(codec, mkMessage('m1', '2026-04-21T00:00:01.000Z', 'whole archive'))
    const [rec] = await getAllMessageRecords()
    await putMessageRecord({ ...rec, encrypted: await toLegacyString(rec.encrypted) })

    const messages = await loadAllMessages(codec)
    expect(messages).toHaveLength(1)
    expect(extractTextContent(messages[0].items)).toContain('whole archive')
  })

  it('a string-shaped record still binds its AAD', async () => {
    const codec = await realCodec()
    await persistMessage(codec, mkMessage('m1', '2026-04-21T00:00:01.000Z', 'bound'))
    const [rec] = await getAllMessageRecords()
    const text = await toLegacyString(rec.encrypted)
    await expect(codec.decrypt(text, messageAAD('c1', 'm1'))).resolves.toContain('bound')
    await expect(codec.decrypt(text, messageAAD('other-conv', 'm1'))).rejects.toThrow()
  })

  it('mixes string-shaped and byte-shaped records in one hydrate', async () => {
    const codec = await realCodec()
    await persistConversation(codec, { ...mkConversation('c1'), title: 'legacy string' })
    await persistConversation(codec, { ...mkConversation('c2'), title: 'new bytes' })
    const records = await getAllConversationRecords()
    const c1 = records.find((r) => r.id === 'c1')!
    await putConversationRecord({ ...c1, encrypted: await toLegacyString(c1.encrypted) })

    const result = await hydrate(codec)
    expect(result.conversations.map((c) => c.title).sort()).toEqual(['legacy string', 'new bytes'])
  })
})

// Connector tool calls (src/connectors/) are unsaved and never replayed; their
// display item is persisted by name only. The sealed record is what the folder
// mirror and the history backup carry, so the assertion is on its plaintext.
describe('connector tool call arguments', () => {
  afterEach(() => vi.unstubAllEnvs())

  const items: ResponseItem[] = [
    {
      type: 'tool_call',
      id: 'fc_linear',
      name: 'linear__get_issue',
      arguments: '{"id":"SECRET-123"}',
    },
    {
      type: 'tool_call',
      id: 'fc_notes',
      name: 'folder__read',
      arguments: '{"path":"Private/Diagnosis.md"}',
    },
    { type: 'tool_call', id: 'fc_docs', name: 'zerosignal_docs', arguments: '{"query":"fees"}' },
    {
      type: 'tool_call',
      id: 'fc_table',
      name: 'query_table',
      arguments: '{"table":"t"}',
      callId: 'call_q',
      output: 'sum\n3',
    },
    { type: 'text', id: 't', text: 'answer', annotations: [] },
  ]

  async function sealedItems(id: string): Promise<ResponseItem[]> {
    const codec = identityCodec()
    await persistConversation(codec, mkConversation('c1'))
    await persistMessage(
      codec,
      mkMessage(id, '2026-09-25T00:00:01.000Z', '', {
        role: 'assistant',
        terminalReason: 'completed-clean',
        dirty: true,
        items,
      }),
    )
    const rec = (await getAllMessageRecords()).find((r) => r.id === id)!
    const plaintext = await codec.decrypt(rec.encrypted, messageAAD('c1', id))
    return (JSON.parse(plaintext) as { items: ResponseItem[] }).items
  }

  it('stores a connector call with empty arguments and docs/table calls unchanged', async () => {
    vi.stubEnv('VITE_ZS_CONNECTORS', '1')
    const sealed = await sealedItems('m-conn')
    expect(sealed[0]).toEqual({ ...items[0], arguments: '' })
    expect(sealed[1]).toEqual({ ...items[1], arguments: '' })
    expect(JSON.stringify(sealed.slice(2))).toBe(JSON.stringify(items.slice(2)))
  })

  // A lookup a limit held back keeps its word through a reload.
  it.each(['limit', 'budget'] as const)(
    "keeps a %s decision on the call's item",
    async (decision) => {
      vi.stubEnv('VITE_ZS_CONNECTORS', '1')
      const codec = identityCodec()
      await persistConversation(codec, mkConversation('c1'))
      const item: ResponseItem = {
        type: 'tool_call',
        id: 'fc_1',
        name: 'folder__read',
        arguments: '',
        connectorDecision: decision,
      }
      await persistMessage(
        codec,
        mkMessage('m-lim', '2026-09-30T00:00:01.000Z', '', {
          role: 'assistant',
          terminalReason: 'completed-clean',
          items: [item],
        }),
      )
      const loaded = (await loadMessagesForConversation(codec, 'c1')).find((m) => m.id === 'm-lim')!
      expect(loaded.items).toEqual([item])
    },
  )

  // The summed receipts survive a reload; the tickets they were keyed by don't.
  it('keeps the billed-token sum, and never the settled ticket ids', async () => {
    const codec = identityCodec()
    await persistConversation(codec, mkConversation('c1'))
    await persistMessage(codec, {
      ...mkMessage('m-sum', '2026-09-30T00:00:01.000Z', 'answer', {
        role: 'assistant',
        terminalReason: 'completed-clean',
        microUsdcCharged: 4_300,
        usageTokens: 3_000,
        billedTokens: 17_000,
      }),
      settledTicketIds: ['ticket-a', 'ticket-b'],
    } as Message)
    const rec = (await getAllMessageRecords()).find((r) => r.id === 'm-sum')!
    const plaintext = await codec.decrypt(rec.encrypted, messageAAD('c1', 'm-sum'))
    expect(plaintext).not.toContain('ticket-a')
    const loaded = (await loadMessagesForConversation(codec, 'c1')).find((m) => m.id === 'm-sum')!
    expect(loaded.microUsdcCharged).toBe(4_300)
    expect(loaded.billedTokens).toBe(17_000)
    expect(loaded.usageTokens).toBe(3_000)
    // A row from before the sum existed has none.
    await persistMessage(codec, mkMessage('m-old', '2026-09-30T00:00:02.000Z', 'old'))
    const old = (await loadMessagesForConversation(codec, 'c1')).find((m) => m.id === 'm-old')!
    expect('billedTokens' in old).toBe(false)
  })

  // The footer's finish time and duration survive a reload, sealed with the
  // rest of the turn rather than beside the public createdAt.
  it('keeps a turn’s finish time inside the sealed blob, and adds none to an older row', async () => {
    const codec = identityCodec()
    await persistConversation(codec, mkConversation('c1'))
    await persistMessage(
      codec,
      mkMessage('m-fin', '2026-10-07T14:40:00.000Z', 'answer', {
        role: 'assistant',
        terminalReason: 'completed-clean',
        finishedAt: '2026-10-07T14:41:04.000Z',
      }),
    )
    const rec = (await getAllMessageRecords()).find((r) => r.id === 'm-fin')!
    expect('finishedAt' in rec).toBe(false)
    const plaintext = await codec.decrypt(rec.encrypted, messageAAD('c1', 'm-fin'))
    expect(plaintext).toContain('"finishedAt":"2026-10-07T14:41:04.000Z"')
    const loaded = (await loadMessagesForConversation(codec, 'c1')).find((m) => m.id === 'm-fin')!
    expect(loaded.finishedAt).toBe('2026-10-07T14:41:04.000Z')
    await persistMessage(codec, mkMessage('m-old', '2026-10-07T14:42:00.000Z', 'old'))
    const oldRec = (await getAllMessageRecords()).find((r) => r.id === 'm-old')!
    const oldPlaintext = await codec.decrypt(oldRec.encrypted, messageAAD('c1', 'm-old'))
    expect(oldPlaintext).not.toContain('finishedAt')
    const old = (await loadMessagesForConversation(codec, 'c1')).find((m) => m.id === 'm-old')!
    expect('finishedAt' in old).toBe(false)
  })

  // Per-step stamps (StepTiming) ride the sealed items: "Thought for Ns" has
  // to read the same after a reload as it did live.
  it('keeps step stamps inside the sealed items, so a thought reads the same after a reload', async () => {
    const codec = identityCodec()
    await persistConversation(codec, mkConversation('c1'))
    const reasoning: ResponseItem = {
      type: 'reasoning',
      id: 'rs_1',
      text: 'weighing it',
      startedAt: '2026-10-08T10:00:00.000Z',
      endedAt: '2026-10-08T10:00:03.200Z',
    }
    const round: ResponseItem = {
      type: 'zs_tool_call',
      id: 'h1',
      callId: 'c1',
      tool: 'zs_web_search',
      status: 'completed',
      startedAt: '2026-10-08T10:00:03.200Z',
      endedAt: '2026-10-08T10:00:05.000Z',
    }
    await persistMessage(
      codec,
      mkMessage('m-step', '2026-10-08T10:00:00.000Z', '', {
        role: 'assistant',
        terminalReason: 'completed-clean',
        items: [reasoning, round],
      }),
    )
    const rec = (await getAllMessageRecords()).find((r) => r.id === 'm-step')!
    expect(JSON.stringify(rec)).not.toContain('2026-10-08T10:00:03.200Z')
    const loaded = (await loadMessagesForConversation(codec, 'c1')).find((m) => m.id === 'm-step')!
    expect(loaded.items).toEqual([reasoning, round])
    const thoughts = loaded.items.filter((it) => it.type === 'reasoning')
    expect(thoughtLabel(thoughtDurationMs(thoughts))).toBe('Thought for 3s')
  })

  // The real pre-7.0 shape: both the item type AND the tool name are the old
  // spelling. Only the type is migrated; the name is read through the tool
  // table's aliases, so the row no longer says "Ran hayai_image_generation".
  it('loads a legacy pre-7.0 round with its old tool name, which the tool table reads', async () => {
    const codec = identityCodec()
    await persistConversation(codec, mkConversation('c1'))
    const legacy = {
      type: 'hayai_tool_call',
      id: 'hytc_img',
      callId: 'call_img',
      tool: 'hayai_image_generation',
      status: 'completed',
    } as unknown as ResponseItem
    await persistMessage(
      codec,
      mkMessage('m-legacy-img', '2026-06-01T00:00:01.000Z', '', {
        role: 'assistant',
        terminalReason: 'completed-clean',
        items: [legacy],
      }),
    )
    const loaded = (await loadMessagesForConversation(codec, 'c1')).find(
      (m) => m.id === 'm-legacy-img',
    )!
    const item = loaded.items[0]
    expect(item).toMatchObject({ type: 'zs_tool_call', tool: 'hayai_image_generation' })
    const entry = resolveTool((item as { tool: string }).tool)
    expect(entry.unmapped).toBeUndefined()
    expect(entry.done({})).toBe('Generated an image')
  })

  // A declined lookup keeps one word on its item, and still no arguments.
  it("keeps a call's decision, never its arguments", async () => {
    vi.stubEnv('VITE_ZS_CONNECTORS', '1')
    const codec = identityCodec()
    await persistConversation(codec, mkConversation('c1'))
    const decided: ResponseItem = {
      type: 'tool_call',
      id: 'fc_denied',
      name: 'linear__list_issues',
      arguments: '{"query":"SECRET-QUERY"}',
      connectorDecision: 'denied',
    }
    await persistMessage(
      codec,
      mkMessage('m-dec', '2026-09-25T00:00:01.000Z', '', {
        role: 'assistant',
        terminalReason: 'completed-clean',
        dirty: true,
        items: [decided],
      }),
    )
    const rec = (await getAllMessageRecords()).find((r) => r.id === 'm-dec')!
    const plaintext = await codec.decrypt(rec.encrypted, messageAAD('c1', 'm-dec'))
    expect(plaintext).not.toContain('SECRET-QUERY')
    expect((JSON.parse(plaintext) as { items: ResponseItem[] }).items[0]).toEqual({
      ...decided,
      arguments: '',
    })
  })

  it('stores everything unchanged in a build without connectors', async () => {
    const sealed = await sealedItems('m-noconn')
    expect(JSON.stringify(sealed)).toBe(JSON.stringify(items))
  })
})
