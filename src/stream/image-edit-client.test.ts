import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  fetchFailedStatus,
  parseImageEditMultipart,
  ZsError,
  type Operator,
  type Request,
  type TEEStatus,
} from '@txnlab/zerosignal'

import {
  CONNECTOR_VERDICT_WAIT_MS,
  setGuardSwitch,
  TAINTED_PENDING_COPY,
  TAINTED_REFUSAL_COPY,
} from '../connectors/guardrails.ts'
import { setCatalogSnapshot } from '../operators/catalog-snapshot.ts'
import type { ConnectorVerdict } from '../operators/tee-attestation.ts'
import type { RecheckedVerdict } from '../operators/tee-recheck.ts'
import { fakeTeeStatus } from '../test/fake-discovery.ts'
import { teeVerdict } from '../test/tee-verdict.ts'
import type { ScriptedRound } from '../test/zs-stream.ts'
import { ZsServerError } from './error-catalog.ts'

const { createMock, recheckMock } = vi.hoisted(() => ({
  createMock: vi.fn(),
  recheckMock:
    vi.fn<
      (
        node: { operatorId: bigint; nodeId: bigint },
        timeoutMs: number,
        signal?: AbortSignal,
      ) => Promise<RecheckedVerdict | undefined>
    >(),
}))

vi.mock('./zs-client.ts', async () =>
  (await import('../test/zs-stream.ts')).zsClientModule((body, o) => createMock(body, o)),
)
vi.mock('../operators/tee-recheck.ts', () => ({ recheckConnectorVerdict: recheckMock }))

import { runImageEdit, type RunImageEditOptions } from './image-edit-client.ts'

// 'hi' base64-encoded — small, deterministic seed payload.
const SEED_DATA_URL = 'data:image/png;base64,aGk='

const opts = (over: Partial<RunImageEditOptions> = {}): RunImageEditOptions => ({
  model: 'flux-edit',
  prompt: 'make it red',
  seedDataUrl: SEED_DATA_URL,
  seedMime: 'image/png',
  requireTee: false,
  signal: new AbortController().signal,
  connectorTainted: false,
  ...over,
})

const request = (): Request => createMock.mock.calls[0][1].request

const bodyText = (req: Request) =>
  req.body instanceof Uint8Array ? new TextDecoder().decode(req.body) : String(req.body)

const buffered = (body: unknown, status = 200): ScriptedRound => ({ reply: { status, body } })

beforeEach(() => {
  createMock.mockReset()
  recheckMock.mockReset()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('runImageEdit', () => {
  it('sends a multipart body the SDK reads the edit’s fields from', async () => {
    createMock.mockResolvedValue(buffered({ data: [{ b64_json: 'AAAA' }] }))
    await runImageEdit(opts())
    const req = request()
    expect(req.endpoint).toBe('/v1/images/edits')
    expect(req.body).toBeInstanceOf(Uint8Array)
    // The SDK sizes the reserve from these, so its own parser must read them.
    expect(parseImageEditMultipart(req.contentType ?? '', req.body)).toMatchObject({
      model: 'flux-edit',
      n: 1,
      stream: true,
    })
    const text = bodyText(req)
    // First line is the dash-boundary the node sniffs from the opened body.
    const firstLine = text.split('\r\n', 1)[0]
    expect(firstLine.startsWith('--')).toBe(true)
    expect(req.contentType).toBe(`multipart/form-data; boundary=${firstLine.slice(2)}`)
    expect(text).toContain('name="image"; filename="image.png"')
    expect(text).toContain('Content-Type: image/png')
    expect(text).toContain('make it red')
    // Decoded seed bytes ('hi') appear in the image part.
    expect(text).toContain('hi')
  })

  it('carries no node pin: a multipart body has nowhere to put one', async () => {
    createMock.mockResolvedValue(buffered({ data: [{ b64_json: 'AAAA' }] }))
    await runImageEdit(opts())
    expect(bodyText(request())).not.toContain('provider')
  })

  it('reports the node the SDK reserved with', async () => {
    createMock.mockResolvedValue({
      ...buffered({ data: [{ b64_json: 'AAAA' }] }),
      before: [
        {
          type: 'reserve.succeeded',
          ticketId: 't1',
          target: { op: 7, node: 4 },
          model: 'flux-edit',
          maxPrice: 10,
          expiresAt: new Date(),
        },
      ],
    })
    const onReserved = vi.fn()
    await runImageEdit(opts({ onReserved }))
    expect(onReserved).toHaveBeenCalledWith({ operatorId: 7, nodeId: 4 })
  })

  it('derives the filename extension from the seed MIME', async () => {
    createMock.mockResolvedValue(buffered({ data: [{ b64_json: 'AAAA' }] }))
    await runImageEdit(opts({ seedDataUrl: 'data:image/webp;base64,aGk=', seedMime: 'image/webp' }))
    const text = bodyText(request())
    expect(text).toContain('filename="image.webp"')
    expect(text).toContain('Content-Type: image/webp')
  })

  it('returns the reply’s images', async () => {
    createMock.mockResolvedValue(buffered({ data: [{ b64_json: 'AAAA' }, { b64_json: 'BBBB' }] }))
    const { images } = await runImageEdit(opts())
    expect(images).toEqual([
      { mime: 'image/png', dataUrl: 'data:image/png;base64,AAAA' },
      { mime: 'image/png', dataUrl: 'data:image/png;base64,BBBB' },
    ])
  })

  it('surfaces the node’s coded error reply', async () => {
    createMock.mockResolvedValue(
      buffered({ error: { code: 'unsupported_image', message: 'bad seed' } }, 422),
    )
    const err = await runImageEdit(opts()).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ZsServerError)
    expect(err).toMatchObject({ code: 'unsupported_image', status: 422 })
  })

  it('throws, labelled as an edit, when the reply has no usable image', async () => {
    createMock.mockResolvedValue(buffered({ data: [{}] }))
    await expect(runImageEdit(opts())).rejects.toThrow('image edit response: no images returned')
  })

  it('rejects a seed that is not a base64 data URL, sending nothing', async () => {
    await expect(runImageEdit(opts({ seedDataUrl: 'https://example.com/x.png' }))).rejects.toThrow(
      /data URL/,
    )
    expect(createMock).not.toHaveBeenCalled()
  })
})

// The picture can show what a connector returned, so under "Only use attested
// nodes for connectors" it goes only where the chat's text may.
describe('an edit in a chat that used connectors', () => {
  const EXPIRY = Math.floor(Date.now() / 1000) + 1800
  const node = (id: number, tee: TEEStatus | undefined) =>
    ({ id, nodeId: 1, ephemeralRecipient: `age1n${id}`, ephemeralExpiry: EXPIRY, tee }) as Operator
  const inEnclave = () =>
    fakeTeeStatus({
      detail: teeVerdict({ posture: { plaintext_terminates: 'in_enclave' } }).detail!,
    })
  const unattested = () => fakeTeeStatus({ verified: false, failureTag: 'measurement_mismatch' })
  const unchecked = () => fetchFailedStatus({ mode: 'dstack-tdx' })

  /** The SDK hands the turn's signal to every question it asks. */
  const STOP = new AbortController().signal

  /** The SDK's part: ask about each node, and fail once every one was refused. */
  const offer = (...nodes: Operator[]) => {
    const admitted: number[] = []
    createMock.mockImplementation(async (_body: unknown, o: { request: Request }) => {
      for (const n of nodes) {
        if (!o.request.admitNode || (await o.request.admitNode(n, STOP))) admitted.push(n.id)
      }
      if (admitted.length === 0) {
        throw new ZsError({ kind: 'no_route', code: 'no_tee_capacity', message: 'none' })
      }
      return buffered({ data: [{ b64_json: 'AAAA' }] })
    })
    return admitted
  }
  const failure = (over: Partial<RunImageEditOptions> = {}) =>
    runImageEdit(opts({ connectorTainted: true, ...over })).catch((e: unknown) => e)

  beforeEach(() => {
    vi.stubEnv('VITE_ZS_CONNECTORS', '1')
    setGuardSwitch('attestedOnly', true)
    // The catalog knows each node under an older key, so one the SDK offers
    // unchecked has no verdict yet, rather than being a stranger.
    setCatalogSnapshot(
      [1n, 2n, 3n].map((id) => ({
        operator: { id, nodeId: 1n, baseUrl: `https://op${id}.example` },
        ephemeralRecipient: 'age1older',
        modelInfos: new Map(),
      })) as never,
    )
  })

  afterEach(() => {
    setCatalogSnapshot([])
    vi.useRealTimers()
    vi.unstubAllEnvs()
    localStorage.clear()
  })

  it('goes only to a node that qualifies', async () => {
    const admitted = offer(node(1, unattested()), node(2, inEnclave()))
    const { images } = await runImageEdit(opts({ connectorTainted: true }))
    expect(images).toHaveLength(1)
    expect(admitted).toEqual([2])
  })

  it('says the node doesn’t qualify when none does', async () => {
    const admitted = offer(node(1, unattested()))
    const err = await failure()
    expect(admitted).toEqual([])
    expect(err).toBeInstanceOf(ZsServerError)
    expect(err).toMatchObject({
      code: 'connector_attested_required',
      message: TAINTED_REFUSAL_COPY,
    })
  })

  // One of them may pass in a moment, so the whole edit is worth retrying.
  it('says to try again when a refused node couldn’t be checked', async () => {
    offer(node(1, unchecked()), node(2, unattested()))
    expect(await failure()).toMatchObject({
      code: 'connector_attestation_pending',
      message: TAINTED_PENDING_COPY,
    })
  })

  describe('checks a node now when no verdict covers its key', () => {
    const answers = (verdict: ConnectorVerdict, recipient = 'age1n1') =>
      recheckMock.mockResolvedValue({ verdict, recipient } as RecheckedVerdict)

    it('and sends to one that qualifies', async () => {
      answers('attested-passthrough')
      const admitted = offer(node(1, unchecked()))
      await runImageEdit(opts({ connectorTainted: true }))
      expect(admitted).toEqual([1])
      expect(recheckMock).toHaveBeenCalledWith(
        { operatorId: 1n, nodeId: 1n },
        CONNECTOR_VERDICT_WAIT_MS,
        STOP,
      )
    })

    // The SDK goes round a busy network again, by when the deadline is gone.
    it('once per key, and keeps what it found', async () => {
      vi.useFakeTimers()
      answers('sealed-local')
      const asked: boolean[] = []
      createMock.mockImplementation(async (_body: unknown, o: { request: Request }) => {
        asked.push(await o.request.admitNode!(node(1, unchecked())))
        await vi.advanceTimersByTimeAsync(CONNECTOR_VERDICT_WAIT_MS + 1)
        asked.push(await o.request.admitNode!(node(1, unchecked())))
        return buffered({ data: [{ b64_json: 'AAAA' }] })
      })
      await runImageEdit(opts({ connectorTainted: true }))
      expect(asked).toEqual([true, true])
      expect(recheckMock).toHaveBeenCalledTimes(1)
    })

    /** Asks about each in turn within one edit, as the SDK's later passes do. */
    const askInTurn = async (...nodes: Operator[]) => {
      const asked: boolean[] = []
      createMock.mockImplementation(async (_body: unknown, o: { request: Request }) => {
        for (const n of nodes) asked.push(await o.request.admitNode!(n))
        return buffered({ data: [{ b64_json: 'AAAA' }] })
      })
      await runImageEdit(opts({ connectorTainted: true }))
      return asked
    }

    // What it found is about a key. A node that rotates mid-edit offers one
    // nothing has checked.
    it('again when the node offers another key', async () => {
      recheckMock.mockResolvedValueOnce({
        verdict: 'sealed-local',
        recipient: 'age1n1',
      } as RecheckedVerdict)
      const rotated = { ...node(1, unchecked()), ephemeralRecipient: 'age1n1next' }
      expect(await askInTurn(node(1, unchecked()), rotated)).toEqual([true, false])
      expect(recheckMock).toHaveBeenCalledTimes(2)
    })

    it('again when the first check couldn’t run', async () => {
      recheckMock
        .mockResolvedValueOnce({ verdict: 'missing', recipient: 'age1n1' } as RecheckedVerdict)
        .mockResolvedValueOnce({ verdict: 'sealed-local', recipient: 'age1n1' } as RecheckedVerdict)
      const same = node(1, unchecked())
      expect(await askInTurn(same, same)).toEqual([false, true])
    })

    // A cycle may have checked this key since the SDK read the node.
    it('or goes by the catalog when the check brings nothing', async () => {
      setCatalogSnapshot([
        {
          operator: { id: 1n, nodeId: 1n, baseUrl: 'https://op1.example' },
          ephemeralRecipient: 'age1n1',
          tee: inEnclave(),
          modelInfos: new Map(),
        },
      ] as never)
      expect(await askInTurn(node(1, unchecked()))).toEqual([true])
      expect(recheckMock).toHaveBeenCalledTimes(1)
    })

    // The SDK's re-probe brings a node with no TEE a key and still no status:
    // that is an answer, not a check to wait for.
    it('and refuses one with no TEE for good', async () => {
      answers('not-attested')
      offer(node(1, undefined))
      expect(await failure()).toMatchObject({ code: 'connector_attested_required' })
    })

    it('but not on a verdict about another key', async () => {
      answers('sealed-local', 'age1rotated')
      const admitted = offer(node(1, unchecked()))
      expect(await failure()).toMatchObject({ code: 'connector_attestation_pending' })
      expect(admitted).toEqual([])
    })

    // The SDK asks about them one after another: each on its own deadline would
    // hold the edit for as many waits as there are nodes.
    it('all under one deadline, from the first check', async () => {
      vi.useFakeTimers()
      recheckMock.mockImplementation(async () => {
        await vi.advanceTimersByTimeAsync(5_000)
        return undefined
      })
      createMock.mockImplementation(async (_body: unknown, o: { request: Request }) => {
        // What the SDK does first (a balance read, a deposit) isn't the check's.
        await vi.advanceTimersByTimeAsync(60_000)
        for (const id of [1, 2, 3]) await o.request.admitNode!(node(id, unchecked()))
        throw new ZsError({ kind: 'no_route', code: 'no_tee_capacity', message: 'none' })
      })
      expect(await failure()).toMatchObject({ code: 'connector_attestation_pending' })
      expect(recheckMock.mock.calls.map(([, timeoutMs]) => timeoutMs)).toEqual([
        CONNECTOR_VERDICT_WAIT_MS,
        CONNECTOR_VERDICT_WAIT_MS - 5_000,
      ])
    })
  })

  it.each([
    ['the switch is off', () => setGuardSwitch('attestedOnly', false), true],
    ['the chat used no connector', () => {}, false],
    ['the build has no connectors', () => vi.stubEnv('VITE_ZS_CONNECTORS', ''), true],
  ])('goes to any node when %s', async (_label, arrange, connectorTainted) => {
    arrange()
    const admitted = offer(node(1, unattested()))
    await runImageEdit(opts({ connectorTainted }))
    expect(admitted).toEqual([1])
  })

  // The SDK says no_tee_capacity too when "Only use attested nodes" left it
  // nothing to ask about. That isn't this rule's refusal.
  it('leaves the SDK’s own no_tee_capacity alone', async () => {
    offer()
    const err = (await failure()) as ZsServerError
    expect(err.zs?.code).toBe('no_tee_capacity')
    expect(err.code).not.toMatch(/^connector_/)
  })

  it('leaves another failure alone after a refusal', async () => {
    createMock.mockImplementation(async (_body: unknown, o: { request: Request }) => {
      await o.request.admitNode!(node(1, unattested()))
      throw new ZsError({ kind: 'busy', code: 'operators_busy', message: 'busy' })
    })
    const err = (await failure()) as ZsServerError
    expect(err.zs?.code).toBe('operators_busy')
    expect(err.code).not.toMatch(/^connector_/)
  })
})
