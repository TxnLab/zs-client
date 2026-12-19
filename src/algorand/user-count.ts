/**
 * The protocol's user count, read from Nodely's GraphQL indexer in one request.
 *
 * Supersedes the paginated indexer sweep in `./app-optins.ts`, which walked up
 * to 25 pages of 1000 accounts through `algosdk.Indexer` to answer the same
 * question. That module is retained but no longer wired up; this is what the
 * Users tile on `/dev/analytics` reads.
 *
 * The query counts live `accountApps` rows for the escrow app:
 *
 *   query AppOptInCount($appId: BigInt!) {
 *     accountApps(condition: { appId: $appId, deleted: false }) { totalCount }
 *   }
 *
 * `deleted: false` is what makes this "currently opted in" rather than "ever
 * opted in" — a payer who closes their deposit (`closeDeposit`, a CloseOut) or
 * migrates via the account sweep drops out of the count, matching the semantics
 * the indexer sweep had.
 *
 * Deliberately a browser `fetch`, not a `createServerFn`: the endpoint sends
 * `access-control-allow-origin: *`, and the static IPFS build
 * (`VITE_ZS_STATIC_BUILD=1`, see `../lib/build-target.ts`) cannot invoke server
 * functions at all.
 */

import { resolveAlgodConfig, type Network } from './algod.ts'
import { resolveEscrowAppId } from './escrow-app-id.ts'

// Nodely's GraphQL indexers. The path segment is a read-only Nodely API token;
// it is inlined into the browser bundle like every other endpoint in
// `./algod.ts` / `./indexer.ts`, and custodies nothing. Localnet has no
// GraphQL indexer — AlgoKit's stack ships the REST indexer only.
const NETWORK_DEFAULTS: Record<Network, string | null> = {
  localnet: null,
  testnet: 'https://testnet-gql.4160.nodely.io/T7V2OIJUI5AYF5IRTJ4S3B6QJI/gql/v0',
  mainnet: 'https://mainnet-gql.4160.nodely.io/T7V2OIJUI5AYF5IRTJ4S3B6QJI/gql/v0',
}

const QUERY =
  'query AppOptInCount($appId: BigInt!) { accountApps(condition: {appId: $appId, deleted: false}) { totalCount } }'

/**
 * The GraphQL endpoint for the resolved network.
 *
 * The network comes from `resolveAlgodConfig()` and is never re-read from env —
 * the same invariant `./indexer.ts` documents, so this can't end up pointed at a
 * different chain than the algod the rest of the app reads.
 * `VITE_ZS_GQL_ENDPOINT` overrides the preset with a full URL (token path
 * included), trailing slashes trimmed.
 */
export function resolveGqlEndpoint(): string {
  const { network } = resolveAlgodConfig()
  const override = import.meta.env.VITE_ZS_GQL_ENDPOINT
  const endpoint = override ? override.replace(/\/+$/, '') : NETWORK_DEFAULTS[network]
  if (!endpoint) {
    throw new Error(`no GraphQL endpoint for ${network}; set VITE_ZS_GQL_ENDPOINT`)
  }
  return endpoint
}

interface GqlResponse {
  data?: { accountApps?: { totalCount?: number } }
  errors?: { message?: string }[]
}

/**
 * Users of the protocol, as of now.
 *
 * The escrow app records **two** `accountApps` rows per user, so the row count
 * is halved to get people. An odd total means a partial record mid-flight;
 * flooring keeps the tile from overstating the population by one.
 *
 * Throws on transport, GraphQL, or shape failures — every caller treats this as
 * non-fatal (the tile shows an em-dash and the rest of the page renders).
 */
export async function fetchEscrowUserCount(): Promise<number> {
  const url = resolveGqlEndpoint()
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    // The app id rides as a variable rather than being interpolated into the
    // query text. Its GraphQL type is BigInt, which travels as a JSON string.
    body: JSON.stringify({ query: QUERY, variables: { appId: resolveEscrowAppId().toString() } }),
  })
  if (!res.ok) {
    throw new Error(`gql: POST ${url} → ${res.status} ${res.statusText}`)
  }

  // GraphQL reports query-level failures as 200 + `errors`, so a bare `res.ok`
  // check is not enough to know the count is real.
  const body = (await res.json()) as GqlResponse
  if (body.errors?.length) {
    throw new Error(`gql: ${body.errors[0]?.message ?? 'query failed'}`)
  }
  const totalCount = body.data?.accountApps?.totalCount
  if (typeof totalCount !== 'number' || !Number.isFinite(totalCount)) {
    throw new Error('gql: response missing accountApps.totalCount')
  }
  return Math.floor(totalCount / 2)
}
