import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { recordJournalEventMock, connectorVerdictForNodeMock } = vi.hoisted(() => ({
  recordJournalEventMock: vi.fn(),
  connectorVerdictForNodeMock: vi.fn(),
}))
vi.mock('../diagnostics/journal.ts', () => ({ recordJournalEvent: recordJournalEventMock }))
vi.mock('../operators/tee-attestation.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../operators/tee-attestation.ts')>()
  return { ...actual, connectorVerdictForNode: connectorVerdictForNodeMock }
})

import { CHAT_VENDOR_IDS, CONNECTOR_LABELS } from './chat-allowlist.ts'
import {
  CONNECTOR_MODEL_DENYLIST,
  CONNECTOR_STATUS_LINES,
  TAINTED_PENDING_COPY,
  TAINTED_REFUSAL_COPY,
  attestedDestination,
  composerGuardView,
  decideConnectorGuardrails,
  getGuardSwitches,
  connectorModelFamily,
  connectorStatusBlock,
  connectorStatusBytes,
  connectorStatusLines,
  privateNodeAvailable,
  isConnectorModelDenied,
  recordGuardDecision,
  setGuardSwitch,
  subscribeGuard,
  webToolsSuppressed,
  type ComposerGuardInput,
  type ConnectorStatusInput,
  type GuardReason,
  type GuardInput,
  type GuardSwitches,
  type RecordedGuardDecision,
} from './guardrails.ts'
import { setConnectorSetting } from './settings.ts'

const ALLOWED = 'deepseek/deepseek-v4.1-flash'
const DEFAULTS: GuardSwitches = { suppressWeb: true, attestedOnly: false }

function input(over: Partial<GuardInput> = {}): GuardInput {
  return {
    requested: true,
    tainted: false,
    modelId: ALLOWED,
    modelSupportsTools: true,
    suppressTools: false,
    verdict: 'missing',
    switches: DEFAULTS,
    ...over,
  }
}

beforeEach(() => {
  localStorage.clear()
  recordJournalEventMock.mockClear()
})
afterEach(() => localStorage.clear())

describe('the dev switches', () => {
  it('default to web suppression on, attested-only off', () => {
    expect(getGuardSwitches()).toEqual(DEFAULTS)
  })

  it('flip only on their explicit stored value', () => {
    setGuardSwitch('suppressWeb', false)
    setGuardSwitch('attestedOnly', true)
    expect(getGuardSwitches()).toEqual({ suppressWeb: false, attestedOnly: true })
    setGuardSwitch('suppressWeb', true)
    expect(getGuardSwitches().suppressWeb).toBe(true)
  })

  // Garbage in the store must not turn the exfiltration rule off, nor turn
  // either opt-in gate on.
  it('read anything but their explicit value as the default', () => {
    localStorage.setItem('hayai:connectorGuard:suppressWeb', 'no')
    localStorage.setItem('hayai:connectorGuard:attestedOnly', 'true')
    expect(getGuardSwitches()).toEqual(DEFAULTS)
  })

  it('announce a change in this tab', () => {
    const seen = vi.fn()
    const off = subscribeGuard(seen)
    setGuardSwitch('suppressWeb', false)
    setGuardSwitch('attestedOnly', true)
    off()
    expect(seen).toHaveBeenCalledTimes(2)
  })

  // Private connectors is the user's setting, not the old dev switch: a value
  // left under the dev key doesn't turn it on.
  it('read Private connectors from the per-profile setting', () => {
    localStorage.setItem('hayai:connectorGuard:attestedOnly', '1')
    expect(getGuardSwitches().attestedOnly).toBe(false)
    setConnectorSetting('privateConnectors', true)
    expect(getGuardSwitches().attestedOnly).toBe(true)
  })
})

describe('the model denylist', () => {
  // Operators serve one model under many ids; the denylist names the family.
  it.each([
    'google/gemini-3.8-flash',
    'gemini-3.8-flash',
    'Gemini-3.8-Flash-FP8',
    'vertex/gemini-3.8-flash-instruct',
    'openrouter/google/gemini-3.8-flash:free',
    ' GOOGLE/Gemini-3.8-Flash ',
    'gemini-3.8-flash-001',
    'google/gemini-3.8-flash-preview',
    'gemini-3.8-flash-preview-2026-05-01',
    'Gemini-3.8-Flash-EXL3',
    'gemini-3.8-flash-w4a16',
    'gemini-3.8-flash-20260501',
    'gemini-3.8-flash-exp',
    'gemini-3.8-flash-experimental',
    'gemini-3.8-flash-latest',
    'gemini-3.8-flash-nf4',
    'google/gemini-3.8-flash:beta-1',
    'gemini-3.8-flash:free ',
  ])('denies %s', (id) => {
    expect(isConnectorModelDenied(id)).toBe(true)
  })

  // A sibling model is a different model: it keeps connectors until it fails too.
  it.each([
    'gemini-3.8-flash-lite',
    'gemini-3.8-flash-lite-preview',
    'google/gemini-3.8-pro',
    'gemini-3.9-flash',
    'deepseek/deepseek-v4.1-flash',
    'DeepSeek-v4.1-Flash-EXL3',
    'kimi-k3',
  ])('allows %s', (id) => {
    expect(isConnectorModelDenied(id)).toBe(false)
  })

  it('does not deny an unknown model', () => {
    expect(isConnectorModelDenied(null)).toBe(false)
  })

  // Only whole suffixes after a hyphen go: a name or a short number is kept.
  it('keeps what isn’t a release or packaging suffix', () => {
    expect(connectorModelFamily('gemini-3.8-flash-12')).toBe('gemini-3.8-flash-12')
    expect(connectorModelFamily('gemini-3.8-flashexp')).toBe('gemini-3.8-flashexp')
    expect(isConnectorModelDenied('gemini-3.8-flashlatest')).toBe(false)
  })

  // The attested MainNet node serves grok (seen 2026-09-25), under per-operator ids. None of them may fall into a denylisted family.
  it.each(['grok-4.6', 'grok-4.7', 'x-ai/grok-4.6', 'xai/Grok-4.7-FP8'])(
    'offers connectors to %s',
    (id) => {
      expect(connectorModelFamily(id)).toMatch(/^grok-4\.[67]$/)
      expect(isConnectorModelDenied(id)).toBe(false)
    },
  )

  it('reduces ids to the family the entries are written in', () => {
    expect(connectorModelFamily('openrouter/google/Gemini-3.8-Flash-FP8:free')).toBe(
      'gemini-3.8-flash',
    )
    for (const entry of CONNECTOR_MODEL_DENYLIST) expect(connectorModelFamily(entry)).toBe(entry)
  })
})

describe('the connector guardrails decision', () => {
  it('offers connectors to a tool-capable model off the denylist with the defaults', () => {
    expect(decideConnectorGuardrails(input())).toEqual({
      gatesPass: true,
      refuseTurn: false,
      reason: 'offered',
      attestedGate: 'off',
      modelDenied: false,
    })
  })

  it('withholds connectors from a denylisted model family', () => {
    expect(decideConnectorGuardrails(input({ modelId: 'google/gemini-3.8-flash' }))).toMatchObject({
      gatesPass: false,
      reason: 'model-denied',
      modelDenied: true,
    })
  })

  it('offers nothing when not asked, or to a model or path without tools', () => {
    expect(decideConnectorGuardrails(input({ requested: false }))).toMatchObject({
      gatesPass: false,
      reason: 'not-requested',
    })
    expect(decideConnectorGuardrails(input({ modelSupportsTools: false }))).toMatchObject({
      gatesPass: false,
      reason: 'tools-unsupported',
    })
    expect(decideConnectorGuardrails(input({ suppressTools: true }))).toMatchObject({
      gatesPass: false,
      reason: 'tools-unsupported',
    })
  })

  describe('with attested-only on', () => {
    const attestedOnly = { ...DEFAULTS, attestedOnly: true }

    it.each(['sealed-local', 'attested-passthrough'] as const)(
      'offers connectors on a %s node',
      (verdict) => {
        expect(decideConnectorGuardrails(input({ switches: attestedOnly, verdict }))).toMatchObject(
          {
            gatesPass: true,
            refuseTurn: false,
            reason: 'offered',
            attestedGate: verdict,
          },
        )
      },
    )

    it.each(['not-attested', 'missing'] as const)(
      'withholds connectors on a %s node without refusing a clean conversation',
      (verdict) => {
        expect(decideConnectorGuardrails(input({ switches: attestedOnly, verdict }))).toMatchObject(
          {
            gatesPass: false,
            refuseTurn: false,
            reason: 'not-attested',
            attestedGate: verdict,
          },
        )
      },
    )

    it.each(['not-attested', 'missing'] as const)(
      'refuses a tainted conversation outright on a %s node',
      (verdict) => {
        expect(
          decideConnectorGuardrails(input({ switches: attestedOnly, verdict, tainted: true })),
        ).toMatchObject({ gatesPass: false, refuseTurn: true, reason: 'tainted-not-attested' })
      },
    )

    // The summariser has no tools but carries the whole history.
    it('refuses a tainted conversation even on the tool-less summariser path', () => {
      expect(
        decideConnectorGuardrails(
          input({ switches: attestedOnly, tainted: true, suppressTools: true, requested: false }),
        ),
      ).toMatchObject({ refuseTurn: true })
    })

    // The tainted refusal admits both attested postures (posture rev 3).
    it.each(['sealed-local', 'attested-passthrough'] as const)(
      'lets a tainted conversation continue on a %s node',
      (verdict) => {
        expect(
          decideConnectorGuardrails(input({ switches: attestedOnly, verdict, tainted: true })),
        ).toMatchObject({ gatesPass: true, refuseTurn: false, reason: 'offered' })
      },
    )
  })

  // Two reasons at once: the model is the one the user can change here, so it
  // is the one the composer names.
  it('names the model before the node when both fail', () => {
    expect(
      decideConnectorGuardrails(
        input({
          modelId: 'google/gemini-3.8-flash',
          switches: { ...DEFAULTS, attestedOnly: true },
          verdict: 'not-attested',
        }),
      ).reason,
    ).toBe('model-denied')
  })

  it('never refuses a turn with attested-only off', () => {
    expect(
      decideConnectorGuardrails(input({ tainted: true, verdict: 'not-attested' })).refuseTurn,
    ).toBe(false)
  })
})

describe('the exfiltration rule', () => {
  it('suppresses web tools when connectors ride this turn or the conversation used them', () => {
    expect(webToolsSuppressed(DEFAULTS, false, true)).toBe(true)
    expect(webToolsSuppressed(DEFAULTS, true, false)).toBe(true)
    expect(webToolsSuppressed(DEFAULTS, false, false)).toBe(false)
  })

  it('is off only by its dev switch', () => {
    const off = { ...DEFAULTS, suppressWeb: false }
    expect(webToolsSuppressed(off, true, true)).toBe(false)
  })
})

describe('the recorded decision', () => {
  const recorded: RecordedGuardDecision = {
    ...decideConnectorGuardrails(input({ modelId: 'google/gemini-3.8-flash' })),
    modelId: 'google/gemini-3.8-flash',
    connectorToolsOffered: false,
    webToolsSuppressed: true,
  }

  it('journals metadata only', () => {
    recordGuardDecision('c1', recorded)
    expect(recordJournalEventMock).toHaveBeenCalledWith({
      category: 'request',
      type: 'request:connector-guardrails',
      conversationId: 'c1',
      payload: {
        connectorToolsOffered: false,
        webToolsSuppressed: true,
        reason: 'model-denied',
        attestedGate: 'off',
        modelDenied: true,
      },
    })
  })
})

describe('what the composer predicts', () => {
  function view(over: Partial<ComposerGuardInput> = {}) {
    return composerGuardView({
      switches: DEFAULTS,
      requested: true,
      tainted: false,
      autoMode: false,
      modelId: ALLOWED,
      modelSupportsTools: true,
      verdict: 'missing',
      connectorToolsLoaded: true,
      webSearchEnabled: true,
      webToolsAdvertised: true,
      reconnectNeeded: false,
      privateNodeAvailable: false,
      ...over,
    })
  }
  const bytes = (over: Partial<ConnectorStatusInput>) =>
    connectorStatusBytes(
      connectorStatusLines({
        reason: 'offered',
        requested: true,
        tainted: false,
        webSuppressed: false,
        webWouldBeOffered: true,
        reconnectNeeded: false,
        privateNodeAvailable: false,
        connectorToolsOffered: false,
        ...over,
      }),
    )

  it('counts the history line in the estimate exactly as the pipeline sends it', () => {
    const history = view({ connectorHistory: true, tainted: true }).statusBytes
    expect(history).toBe(
      bytes({
        tainted: true,
        webSuppressed: true,
        connectorToolsOffered: true,
        connectorHistory: true,
      }),
    )
    expect(history).toBeGreaterThan(view({ tainted: true }).statusBytes)
  })

  it('offers connectors and holds web search off while they ride', () => {
    expect(view()).toEqual({
      gatesPass: true,
      webToolsSuppressed: true,
      unavailable: null,
      statusBytes: bytes({ webSuppressed: true, connectorToolsOffered: true }),
    })
  })

  // In lockstep with the pipeline, which adds the line when tools[] carries them.
  it('counts the read-only line when connector tools ride, and only then', () => {
    expect(view({ webSearchEnabled: false }).statusBytes).toBe(
      connectorStatusBytes([CONNECTOR_STATUS_LINES.readOnly]),
    )
    // Definitions not loaded yet: the turn will carry none, so no line.
    expect(view({ webSearchEnabled: false, connectorToolsLoaded: false }).statusBytes).toBe(0)
    expect(view({ requested: false }).statusBytes).toBe(0)
    expect(view({ modelId: 'google/gemini-3.8-flash' }).statusBytes).toBe(
      bytes({ reason: 'model-denied' }),
    )
  })

  it('holds web search off for good once the chat used connectors, none on', () => {
    expect(view({ requested: false, tainted: true })).toMatchObject({
      webToolsSuppressed: true,
      unavailable: null,
      statusBytes: bytes({
        requested: false,
        reason: 'not-requested',
        tainted: true,
        webSuppressed: true,
      }),
    })
  })

  it('counts no status bytes for a chat with nothing on and nothing used', () => {
    expect(view({ requested: false })).toEqual({
      gatesPass: false,
      webToolsSuppressed: false,
      unavailable: null,
      statusBytes: 0,
    })
  })

  // The + menu says it before anything is on.
  // A chat that used connectors, on a node that isn't attested: paused whether
  // or not a connector is on right now, so the chips and + menu say so.
  it('says a tainted chat is paused on a node that isn’t attested', () => {
    const on = { ...DEFAULTS, attestedOnly: true }
    const tainted = {
      switches: on,
      tainted: true,
      requested: false,
      verdict: 'not-attested' as const,
    }
    expect(view(tainted).unavailable).toBe('private-no-node')
    expect(view({ ...tainted, privateNodeAvailable: true }).unavailable).toBe('private-other-node')
  })

  it('says a denylisted or tool-less model is unavailable, on or not', () => {
    for (const requested of [false, true]) {
      expect(view({ requested, modelId: 'google/gemini-3.8-flash' }).unavailable).toBe('model')
      expect(view({ requested, modelSupportsTools: false }).unavailable).toBe('model')
    }
    expect(view({ modelId: 'google/gemini-3.8-flash' }).gatesPass).toBe(false)
  })

  it('tells the attested mode with no node from a node that isn’t attested', () => {
    const on = { ...DEFAULTS, attestedOnly: true }
    expect(view({ switches: on, verdict: 'not-attested' }).unavailable).toBe('private-no-node')
    expect(
      view({ switches: on, verdict: 'not-attested', privateNodeAvailable: true }).unavailable,
    ).toBe('private-other-node')
    for (const verdict of ['sealed-local', 'attested-passthrough'] as const) {
      expect(view({ switches: on, verdict, privateNodeAvailable: true }).unavailable).toBe(null)
    }
    // Auto picks the node at send time, and may pick the attested one.
    expect(
      view({ switches: on, autoMode: true, verdict: 'missing', privateNodeAvailable: true })
        .unavailable,
    ).toBe(null)
    expect(view({ switches: on, autoMode: true, verdict: 'missing' }).unavailable).toBe(
      'private-no-node',
    )
  })

  it('counts the reconnect line when a connector on in the chat needs it', () => {
    expect(view({ reconnectNeeded: true }).statusBytes).toBe(
      bytes({ webSuppressed: true, reconnectNeeded: true, connectorToolsOffered: true }),
    )
  })

  // As the pipeline: no web line on a node that doesn't advertise the web tools.
  it('counts no web line where the node offers no web tools', () => {
    const readOnlyOnly = connectorStatusBytes([CONNECTOR_STATUS_LINES.readOnly])
    expect(view({ webToolsAdvertised: false }).statusBytes).toBe(readOnlyOnly)
    expect(view({ webSearchEnabled: false }).statusBytes).toBe(readOnlyOnly)
  })

  it('counts the other-node line when an attested node exists elsewhere', () => {
    const on = { ...DEFAULTS, attestedOnly: true }
    expect(
      view({ switches: on, verdict: 'not-attested', privateNodeAvailable: true }).statusBytes,
    ).toBe(connectorStatusBytes([CONNECTOR_STATUS_LINES.privateOtherNode]))
  })

  // As the pipeline: a tool-less model gets no web tools, so no web line.
  it('counts no web line for a tool-less model, even in a tainted chat', () => {
    expect(view({ tainted: true, requested: false, modelSupportsTools: false }).statusBytes).toBe(0)
  })

  it('counts the model line on a denylisted model', () => {
    expect(view({ modelId: 'google/gemini-3.8-flash' }).statusBytes).toBe(
      bytes({ reason: 'model-denied' }),
    )
  })
})

describe('the tainted refusal copy', () => {
  it('names the attested rule and says nothing was sent or charged', () => {
    expect(TAINTED_REFUSAL_COPY).toBe(
      'This chat can only continue on an attested node. It used connectors, which are set to ' +
        "attested nodes only, so it isn't sent to a node that isn't attested. Nothing was sent " +
        'or charged.',
    )
  })
})

describe('the pending refusal copy', () => {
  it('says the key wasn’t checked yet, not that the node isn’t attested', () => {
    expect(TAINTED_PENDING_COPY).toBe(
      'This chat can only continue on an attested node. It used connectors, which are set to ' +
        "attested nodes only, and this node's key hasn't been checked yet. Nothing was sent or " +
        'charged. Try again in a moment.',
    )
  })
})

describe('the verdict literals', () => {
  // tee-attestation.ts spells these out to keep the verifier in its lazy chunk;
  // this pins them to the SDK verifier's constants.
  it('match the verifier’s constants', async () => {
    const { PLAINTEXT_IN_ENCLAVE, PLAINTEXT_NAMED_UPSTREAM, VERIFIER_ID_DSTACK } =
      await import('@txnlab/zerosignal/tee')
    expect(PLAINTEXT_IN_ENCLAVE).toBe('in_enclave')
    expect(PLAINTEXT_NAMED_UPSTREAM).toBe('named_upstream')
    expect(VERIFIER_ID_DSTACK).toBe('dstack-tdx')
  })
})

describe('where an attested node sends connector content (1i)', () => {
  it('keeps it on a sealed-local node', () => {
    expect(attestedDestination('sealed-local', null)).toEqual({ kind: 'sealed-local' })
  })

  it('names the upstream on a passthrough node', () => {
    expect(attestedDestination('attested-passthrough', 'api.x.ai')).toEqual({
      kind: 'passthrough',
      upstreamHost: 'api.x.ai',
    })
  })

  // No host to name: the card keeps the operator line (the safe direction).
  it('is null for a passthrough verdict with no host', () => {
    expect(attestedDestination('attested-passthrough', null)).toBeNull()
    expect(attestedDestination('attested-passthrough', '')).toBeNull()
  })

  it('is null on any node that isn’t attested, whatever host is passed', () => {
    expect(attestedDestination('not-attested', 'api.x.ai')).toBeNull()
    expect(attestedDestination('missing', 'api.x.ai')).toBeNull()
  })
})

describe('the model-side status lines', () => {
  const base: ConnectorStatusInput = {
    reason: 'offered',
    requested: true,
    tainted: false,
    webSuppressed: false,
    webWouldBeOffered: true,
    reconnectNeeded: false,
    privateNodeAvailable: false,
    connectorToolsOffered: false,
  }
  const lines = (over: Partial<ConnectorStatusInput>) => connectorStatusLines({ ...base, ...over })

  it('say earlier connector answers were grounded, only when a connector call ran', () => {
    expect(CONNECTOR_STATUS_LINES.history).toBe(
      "Earlier answers in this conversation used lookups in the user's connectors. Those " +
        "results aren't kept, so you can't see them here, but the answers were based on them. " +
        "Don't treat them as invented. Don't reuse ids from them either: look again if you need " +
        'them.',
    )
    expect(lines({})).not.toContain(CONNECTOR_STATUS_LINES.history)
    expect(lines({ connectorHistory: false })).not.toContain(CONNECTOR_STATUS_LINES.history)
    // Last, after whatever is withheld, whatever this attempt's state.
    expect(lines({ connectorHistory: true, connectorToolsOffered: true })).toEqual([
      CONNECTOR_STATUS_LINES.readOnly,
      CONNECTOR_STATUS_LINES.history,
    ])
    expect(lines({ connectorHistory: true, requested: false, tainted: true })).toEqual([
      CONNECTOR_STATUS_LINES.history,
    ])
    expect(lines({ connectorHistory: true, reason: 'model-denied' })).toEqual([
      CONNECTOR_STATUS_LINES.model,
      CONNECTOR_STATUS_LINES.history,
    ])
  })

  it('lead with "withheld" only when something is', () => {
    const lead = 'Some capabilities are withheld in this conversation.'
    const historyOnly = connectorStatusBlock([CONNECTOR_STATUS_LINES.history])
    expect(historyOnly).toBe(
      `<connector_status>\n- ${CONNECTOR_STATUS_LINES.history}\n</connector_status>`,
    )
    expect(historyOnly).not.toContain(lead)
    expect(
      connectorStatusBlock([CONNECTOR_STATUS_LINES.webTainted, CONNECTOR_STATUS_LINES.history]),
    ).toContain(lead)
  })

  it('say a balance too low for a lookup and its answer paused the connectors', () => {
    expect(lines({ balanceShort: true })).toEqual([CONNECTOR_STATUS_LINES.balance])
    // Only in a chat that has a connector on.
    expect(lines({ balanceShort: true, requested: false })).toEqual([])
  })

  it('say the connectors are read-only on an attempt that offers their tools', () => {
    expect(CONNECTOR_STATUS_LINES.readOnly).toBe(
      "The user's connectors are read-only: you can look things up but can't create, edit or " +
        'delete anything in them.',
    )
    expect(lines({ connectorToolsOffered: true })).toEqual([CONNECTOR_STATUS_LINES.readOnly])
    expect(lines({ connectorToolsOffered: true, webSuppressed: true })).toEqual([
      CONNECTOR_STATUS_LINES.webActive,
      CONNECTOR_STATUS_LINES.readOnly,
    ])
    expect(lines({ connectorToolsOffered: true, reconnectNeeded: true })).toEqual([
      CONNECTOR_STATUS_LINES.readOnly,
      CONNECTOR_STATUS_LINES.reconnect,
    ])
  })

  // Switched on isn't offered: a tainted chat, a denied model, a paused one.
  it('leave the read-only line out when no connector tools ride', () => {
    for (const reason of ['not-requested', 'model-denied', 'not-attested'] as const) {
      expect(lines({ reason, tainted: true, webSuppressed: true })).not.toContain(
        CONNECTOR_STATUS_LINES.readOnly,
      )
    }
    expect(lines({})).toEqual([])
  })

  it('are empty when nothing is withheld', () => {
    expect(lines({})).toEqual([])
    expect(connectorStatusBlock([])).toBe('')
    expect(connectorStatusBytes([])).toBe(0)
  })

  it('name the web-search reason only when web search would otherwise ride', () => {
    expect(lines({ webSuppressed: true })).toEqual([CONNECTOR_STATUS_LINES.webActive])
    expect(lines({ webSuppressed: true, tainted: true })).toEqual([
      CONNECTOR_STATUS_LINES.webTainted,
    ])
    expect(lines({ webSuppressed: true, webWouldBeOffered: false })).toEqual([])
  })

  it('say the attested-mode pauses in the rev 3 wording', () => {
    expect(CONNECTOR_STATUS_LINES.privateNoNode).toBe(
      "The user's connectors are paused: the user allows them only on attested nodes, and none " +
        'is available right now.',
    )
    expect(CONNECTOR_STATUS_LINES.privateOtherNode).toBe(
      "The user's connectors are paused: the user allows them only on attested nodes, and this " +
        "node isn't attested.",
    )
  })

  it('give one line per withheld connector state, only for a chat that asked', () => {
    expect(lines({ reason: 'model-denied' })).toEqual([CONNECTOR_STATUS_LINES.model])
    expect(lines({ reason: 'tools-unsupported' })).toEqual([CONNECTOR_STATUS_LINES.model])
    expect(lines({ reason: 'not-attested' })).toEqual([CONNECTOR_STATUS_LINES.privateNoNode])
    expect(lines({ reason: 'not-attested', privateNodeAvailable: true })).toEqual([
      CONNECTOR_STATUS_LINES.privateOtherNode,
    ])
    expect(lines({ reconnectNeeded: true })).toEqual([CONNECTOR_STATUS_LINES.reconnect])
    // Reconnecting is moot when the model can't use connectors anyway.
    expect(lines({ reason: 'model-denied', reconnectNeeded: true })).toEqual([
      CONNECTOR_STATUS_LINES.model,
    ])
    expect(lines({ requested: false, reason: 'not-requested', reconnectNeeded: true })).toEqual([])
    expect(lines({ requested: false, reason: 'model-denied' })).toEqual([])
  })

  // UTF-8 bytes, not UTF-16 units: the reconnect line's "→" is three bytes.
  it('count the reconnect line in UTF-8', () => {
    const l = [CONNECTOR_STATUS_LINES.reconnect]
    const wire = JSON.stringify(`\n\n${connectorStatusBlock(l)}`)
    expect(connectorStatusBytes(l)).toBe(new TextEncoder().encode(wire).length - 2)
    expect(connectorStatusBytes(l)).toBeGreaterThan(wire.length - 2)
  })

  it('wrap the lines in one block, and count its bytes with the joining blank line', () => {
    const l = lines({ webSuppressed: true, tainted: true, reason: 'model-denied' })
    const block = connectorStatusBlock(l)
    expect(block.startsWith('<connector_status>\n')).toBe(true)
    expect(block.endsWith('\n</connector_status>')).toBe(true)
    expect(block).toContain(
      `- ${CONNECTOR_STATUS_LINES.webTainted}\n- ${CONNECTOR_STATUS_LINES.model}`,
    )
    // Wire bytes: every newline is a two-byte escape in the JSON body.
    const newlines = (`\n\n${block}`.match(/\n/g) ?? []).length
    expect(connectorStatusBytes(l)).toBe(new TextEncoder().encode(`\n\n${block}`).length + newlines)
  })

  // The block reaches nodes whose operator can read it: no vendor, in any state.
  it('never name a vendor, in any combination', () => {
    const reasons: GuardReason[] = [
      'offered',
      'not-requested',
      'tools-unsupported',
      'model-denied',
      'not-attested',
      'tainted-not-attested',
    ]
    const flags = [false, true]
    for (const reason of reasons)
      for (const requested of flags)
        for (const tainted of flags)
          for (const webSuppressed of flags)
            for (const reconnectNeeded of flags)
              for (const privateNodeAvailable of flags)
                for (const connectorToolsOffered of flags)
                  for (const connectorHistory of flags)
                    for (const balanceShort of flags) {
                      const text = connectorStatusBlock(
                        connectorStatusLines({
                          reason,
                          requested,
                          tainted,
                          webSuppressed,
                          webWouldBeOffered: true,
                          reconnectNeeded,
                          privateNodeAvailable,
                          connectorToolsOffered,
                          connectorHistory,
                          balanceShort,
                        }),
                      ).toLowerCase()
                      const names = [
                        ...CHAT_VENDOR_IDS,
                        ...Object.values(CONNECTOR_LABELS).map((l) => l.toLowerCase()),
                        'notes',
                        'drive',
                        '__',
                        // Nor the upstream an attested node forwards to.
                        'x.ai',
                        'xai',
                        'grok',
                      ]
                      for (const name of names) expect(text).not.toContain(name)
                    }
  })
})

describe('whether an attested node can run connectors', () => {
  type Model = { id?: string; toolUse?: boolean }
  const row = (nodeId: bigint, models: Model[], tee = true) => ({
    operator: { id: 1n, nodeId, baseUrl: 'https://n' },
    ...(tee ? { tee: { mode: 'dstack-tdx' } as never } : {}),
    ephemeralRecipient: 'age1x',
    modelInfos: new Map(models.map((m, i) => [m.id ?? `m${i}`, { toolUse: m.toolUse }])),
  })
  const VERDICTS: Record<string, string> = {
    '1': 'sealed-local',
    '2': 'not-attested',
    '3': 'attested-passthrough',
    '4': 'missing',
  }
  beforeEach(() => {
    connectorVerdictForNodeMock.mockImplementation(
      (_rows, t: { nodeId: bigint }) => VERDICTS[String(t.nodeId)] ?? 'not-attested',
    )
  })

  it('needs a qualifying node serving a tool-capable model', () => {
    expect(privateNodeAvailable([])).toBe(false)
    expect(privateNodeAvailable([row(2n, [{}])])).toBe(false)
    expect(privateNodeAvailable([row(1n, [{ toolUse: false }])])).toBe(false)
    expect(privateNodeAvailable([row(1n, [], true)])).toBe(false)
    expect(privateNodeAvailable([row(1n, [{}], false)])).toBe(false)
    expect(privateNodeAvailable([row(2n, [{}]), row(1n, [{ toolUse: false }, {}])])).toBe(true)
  })

  it('counts both attested postures, and not a node without a verdict yet', () => {
    expect(privateNodeAvailable([row(1n, [{ toolUse: true }])])).toBe(true)
    expect(privateNodeAvailable([row(3n, [{ toolUse: true }])])).toBe(true)
    expect(privateNodeAvailable([row(4n, [{ toolUse: true }])])).toBe(false)
  })

  // A model connectors can't run on doesn't make a node one they can use.
  it('skips a denylisted model family', () => {
    expect(privateNodeAvailable([row(3n, [{ id: 'google/gemini-3.8-flash' }])])).toBe(false)
    expect(
      privateNodeAvailable([
        row(3n, [{ id: 'Gemini-3.8-Flash-FP8' }, { id: ALLOWED, toolUse: false }]),
      ]),
    ).toBe(false)
    expect(
      privateNodeAvailable([row(3n, [{ id: 'google/gemini-3.8-flash' }, { id: ALLOWED }])]),
    ).toBe(true)
  })
})
