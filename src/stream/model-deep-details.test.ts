import { describe, expect, it, vi } from 'vitest'
import type { DetailsTarget } from '@txnlab/zerosignal'
import { SIGNED_NODE, fetchSignedDeepDetails, signedFetch } from '../test/signed-details.ts'
import {
  DETAILS_EXPAND_COORDINATES,
  DETAILS_EXPAND_DIGEST,
  fetchModelDeepDetails,
} from './operator-details.ts'
import { PROTO_VERSION, RELAY_PATH, RELAY_PATH_HEADER } from '@txnlab/zs-proto/wire'

const NODE = 'http://localhost/api/zs'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function modelsBody(...entries: unknown[]): unknown {
  return { operator_id: 7, models: entries }
}

describe('fetchModelDeepDetails (deep-fetch primitive)', () => {
  it('sends the scoped ?model=&expand= query and parses the scoped entry', async () => {
    let captured = ''
    const fetchMock = (async (input: string | URL) => {
      captured = String(input)
      return jsonResponse(
        modelsBody({ id: 'm1', input_modalities: ['text', 'image'], output_modalities: ['text'] }),
      )
    }) as unknown as typeof fetch

    const info = await fetchSignedDeepDetails(
      NODE,
      'm1',
      [DETAILS_EXPAND_COORDINATES, DETAILS_EXPAND_DIGEST],
      fetchMock,
    )

    const url = new URL(captured)
    expect(url.pathname).toBe('/api/zs/v1/zs/details')
    expect(url.searchParams.get('model')).toBe('m1')
    expect(url.searchParams.get('expand')).toBe('coordinates,digest')
    expect(info).not.toBeNull()
    expect(info?.inputModalities).toEqual(['text', 'image'])
  })

  it('escapes a model id containing a slash', async () => {
    let captured = ''
    const fetchMock = (async (input: string | URL) => {
      captured = String(input)
      return jsonResponse(
        modelsBody({
          id: 'Qwen/Qwen2.5-7B',
          input_modalities: ['text'],
          output_modalities: ['text'],
        }),
      )
    }) as unknown as typeof fetch

    const info = await fetchSignedDeepDetails(
      NODE,
      'Qwen/Qwen2.5-7B',
      [DETAILS_EXPAND_DIGEST],
      fetchMock,
    )
    expect(new URL(captured).searchParams.get('model')).toBe('Qwen/Qwen2.5-7B')
    expect(info).not.toBeNull()
  })

  it('returns null when the scoped model is absent from the response', async () => {
    const fetchMock = (async () =>
      jsonResponse(modelsBody({ id: 'other' }))) as unknown as typeof fetch
    expect(
      await fetchSignedDeepDetails(NODE, 'm1', [DETAILS_EXPAND_COORDINATES], fetchMock),
    ).toBeNull()
  })

  it('fails open to null on non-ok status', async () => {
    const fetchMock = (async () => new Response('nope', { status: 503 })) as unknown as typeof fetch
    expect(await fetchSignedDeepDetails(NODE, 'm1', [DETAILS_EXPAND_DIGEST], fetchMock)).toBeNull()
  })

  it('fails open to null on a transport throw', async () => {
    const fetchMock = (async () => {
      throw new Error('offline')
    }) as unknown as typeof fetch
    expect(await fetchSignedDeepDetails(NODE, 'm1', [DETAILS_EXPAND_DIGEST], fetchMock)).toBeNull()
  })

  it('fails open to null on a malformed body', async () => {
    const fetchMock = (async () =>
      new Response('not json {{{', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as unknown as typeof fetch
    expect(
      await fetchModelDeepDetails(
        NODE,
        SIGNED_NODE,
        'm1',
        [DETAILS_EXPAND_DIGEST],
        fetchMock,
        null,
      ),
    ).toBeNull()
  })

  // The panel states a node's weights as that node's own claim, so an answer
  // the node didn't sign must read as no answer.
  it.each<[string, DetailsTarget, (inner: typeof fetch) => typeof fetch]>([
    ['nobody signed', SIGNED_NODE, (inner) => inner],
    ['another key signed', { ...SIGNED_NODE, signingKey: new Uint8Array(32).fill(1) }, signedFetch],
    ['another node signed', { ...SIGNED_NODE, node: 1 }, signedFetch],
    [
      'the node signed for another deployment',
      { ...SIGNED_NODE, deployment: new Uint8Array(32).fill(8) },
      signedFetch,
    ],
  ])('refuses an answer %s', async (_name, target, sign) => {
    const inner = vi.fn(async () => jsonResponse(modelsBody({ id: 'm1' })))
    const info = await fetchModelDeepDetails(
      NODE,
      target,
      'm1',
      [DETAILS_EXPAND_DIGEST],
      sign(inner as unknown as typeof fetch),
      null,
    )
    expect(inner).toHaveBeenCalledTimes(1)
    expect(info).toBeNull()
  })

  it('sends nothing while the deployment is unknown', async () => {
    const inner = vi.fn(async () => jsonResponse(modelsBody({ id: 'm1' })))
    const info = await fetchModelDeepDetails(
      NODE,
      { ...SIGNED_NODE, deployment: undefined },
      'm1',
      [DETAILS_EXPAND_DIGEST],
      signedFetch(inner as unknown as typeof fetch),
      null,
    )
    expect(info).toBeNull()
    expect(inner).not.toHaveBeenCalled()
  })
})

// The bare list and the scoped deep entry are read alike, so these exercise the
// weights-integrity reading through the deep fetch.
describe('deep details weights-integrity', () => {
  const digest = `sha256:${'a'.repeat(64)}`

  it('parses the hot weights_digest + weights_unverifiable into ModelInfo', async () => {
    const fetchMock = (async () =>
      jsonResponse(
        modelsBody({
          id: 'm1',
          input_modalities: ['text'],
          output_modalities: ['text'],
          weights_digest: digest,
          weights_unverifiable: false,
        }),
      )) as unknown as typeof fetch
    const info = await fetchSignedDeepDetails(NODE, 'm1', [DETAILS_EXPAND_DIGEST], fetchMock)
    expect(info?.weightsDigest).toBe(digest)
    expect(info?.weightsUnverifiable).toBe(false)
    expect(info?.weightsUnverifiableReason).toBeUndefined()
  })

  it('surfaces the deep weights_unverifiable_reason for a remote model', async () => {
    const fetchMock = (async () =>
      jsonResponse(
        modelsBody({
          id: 'm1',
          input_modalities: ['text'],
          output_modalities: ['text'],
          weights_unverifiable: true,
          weights_unverifiable_reason: 'no_local_weights',
        }),
      )) as unknown as typeof fetch
    const info = await fetchSignedDeepDetails(NODE, 'm1', [DETAILS_EXPAND_DIGEST], fetchMock)
    expect(info?.weightsUnverifiable).toBe(true)
    expect(info?.weightsUnverifiableReason).toBe('no_local_weights')
    expect(info?.weightsDigest).toBeUndefined()
  })

  it('ignores an empty weights_digest and a non-boolean weights_unverifiable', async () => {
    const fetchMock = (async () =>
      jsonResponse(
        modelsBody({
          id: 'm1',
          input_modalities: ['text'],
          weights_digest: '',
          weights_unverifiable: 'yes',
        }),
      )) as unknown as typeof fetch
    const info = await fetchSignedDeepDetails(NODE, 'm1', [DETAILS_EXPAND_DIGEST], fetchMock)
    expect(info?.weightsDigest).toBeUndefined()
    expect(info?.weightsUnverifiable).toBeUndefined()
  })

  it('surfaces the deep weights_digest_trust for a verifiable model', async () => {
    const fetchMock = (async () =>
      jsonResponse(
        modelsBody({
          id: 'm1',
          input_modalities: ['text'],
          output_modalities: ['text'],
          weights_digest: digest,
          weights_digest_trust: 'node_supervised',
        }),
      )) as unknown as typeof fetch
    const info = await fetchSignedDeepDetails(NODE, 'm1', [DETAILS_EXPAND_DIGEST], fetchMock)
    expect(info?.weightsDigest).toBe(digest)
    expect(info?.weightsDigestTrust).toBe('node_supervised')
  })

  it('ignores an empty weights_digest_trust; absent on an unverifiable model', async () => {
    const fetchMock = (async () =>
      jsonResponse(
        modelsBody({
          id: 'm1',
          input_modalities: ['text'],
          weights_unverifiable: true,
          weights_unverifiable_reason: 'image_model',
          weights_digest_trust: '',
        }),
      )) as unknown as typeof fetch
    const info = await fetchSignedDeepDetails(NODE, 'm1', [DETAILS_EXPAND_DIGEST], fetchMock)
    expect(info?.weightsDigestTrust).toBeUndefined()
  })

  it('surfaces the registry verdict and the declaration conflict', async () => {
    // The node advertises the RUNTIME's digest when the operator's declaration
    // contradicts it, flagged with weights_declaration_conflict — the one signal
    // a digest copied off a public registry page cannot suppress. Both fields
    // are deep-only and orthogonal to each other.
    const fetchMock = (async () =>
      jsonResponse(
        modelsBody({
          id: 'm1',
          input_modalities: ['text'],
          output_modalities: ['text'],
          weights_digest: digest,
          weights_digest_trust: 'runtime_attested',
          weights_registry_match: 'mismatch',
          weights_declaration_conflict: true,
        }),
      )) as unknown as typeof fetch
    const info = await fetchSignedDeepDetails(NODE, 'm1', [DETAILS_EXPAND_DIGEST], fetchMock)
    expect(info?.weightsDigestTrust).toBe('runtime_attested')
    expect(info?.weightsRegistryMatch).toBe('mismatch')
    expect(info?.weightsDeclarationConflict).toBe(true)
  })

  it('ignores an empty weights_registry_match and leaves the conflict flag unset', async () => {
    const fetchMock = (async () =>
      jsonResponse(
        modelsBody({
          id: 'm1',
          input_modalities: ['text'],
          output_modalities: ['text'],
          weights_digest: digest,
          weights_registry_match: '',
        }),
      )) as unknown as typeof fetch
    const info = await fetchSignedDeepDetails(NODE, 'm1', [DETAILS_EXPAND_DIGEST], fetchMock)
    expect(info?.weightsRegistryMatch).toBeUndefined()
    expect(info?.weightsDeclarationConflict).toBeUndefined()
  })

  // In privacy mode the drill-in must ride the relay: a direct GET would show
  // the node the user's IP.
  it('goes through the relay hop, carrying the scoped query as the inner path', async () => {
    let captured = ''
    let headers = new Headers()
    const fetchMock = (async (input: string | URL, init?: RequestInit) => {
      captured = String(input)
      headers = new Headers(init?.headers)
      return jsonResponse(modelsBody({ id: 'm1' }))
    }) as unknown as typeof fetch
    const hop = {
      baseUrl: 'https://relay.example',
      targetId: 7,
      targetNodeId: 0,
      relayId: 3,
      relayNodeId: 0,
      relayProtoVersion: PROTO_VERSION,
    }

    const info = await fetchSignedDeepDetails(NODE, 'm1', [DETAILS_EXPAND_DIGEST], fetchMock, hop)
    expect(info).not.toBeNull()
    expect(captured.startsWith(hop.baseUrl + RELAY_PATH)).toBe(true)
    const inner = new URL(headers.get(RELAY_PATH_HEADER)!, 'https://node.example')
    expect(inner.pathname).toBe('/v1/zs/details')
    expect(inner.searchParams.get('model')).toBe('m1')
    expect(inner.searchParams.get('expand')).toBe('digest')
  })
})
