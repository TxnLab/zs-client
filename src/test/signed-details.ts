/**
 * A node's signed answers to a details request, for the suites that fake the
 * fetch: the SDK reads nothing the node didn't sign for that request, so a bare
 * JSON body would test only the refusal.
 */

import type { DetailsTarget } from '@txnlab/zerosignal'
import type { RelayHop } from '@txnlab/zerosignal/routing'
import { inMemoryEd25519Signer, signDetails } from '@txnlab/zs-proto/ticket'
import { RELAY_PATH_HEADER } from '@txnlab/zs-proto/wire'

import { fetchModelDeepDetails, type ModelInfo } from '../stream/operator-details.ts'

const SEED = new Uint8Array(32).fill(7)
/** The public half of SEED. */
const PUBLIC_KEY = Uint8Array.from(
  'ea4a6c63e29c520abef5507b132ec5f9954776aebebe7b92421eea691446d22c'.match(/../g)!,
  (h) => parseInt(h, 16),
)
const DEPLOYMENT = new Uint8Array(32).fill(9)

/** The node signedFetch answers as. */
export const SIGNED_NODE: DetailsTarget = {
  op: 7,
  node: 0,
  signingKey: PUBLIC_KEY,
  deployment: DEPLOYMENT,
}

/** `inner`, with every 2xx body signed by SIGNED_NODE for the request it answers. */
export function signedFetch(inner: typeof fetch): typeof fetch {
  return async (input, init) => {
    const resp = await inner(input, init)
    if (!resp.ok) return resp
    // The node signs the query it was asked, which a relay hop carries in a header.
    const asked = new Headers(init?.headers).get(RELAY_PATH_HEADER) ?? String(input)
    const rawQuery = asked.slice(asked.indexOf('?') + 1)
    const signed = await signDetails(
      inMemoryEd25519Signer(new Map([['node', SEED]])),
      'node',
      DEPLOYMENT,
      SIGNED_NODE.op,
      SIGNED_NODE.node,
      rawQuery,
      await resp.text(),
    )
    return new Response(JSON.stringify(signed), { status: resp.status, headers: resp.headers })
  }
}

/** fetchModelDeepDetails against a node that signs what `inner` answers. */
export function fetchSignedDeepDetails(
  baseUrl: string,
  modelId: string,
  expand: string[],
  inner: typeof fetch,
  hop: RelayHop | null = null,
): Promise<ModelInfo | null> {
  return fetchModelDeepDetails(baseUrl, SIGNED_NODE, modelId, expand, signedFetch(inner), hop)
}
