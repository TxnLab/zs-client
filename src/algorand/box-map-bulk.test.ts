import type { ABIStruct, StructField } from '@algorandfoundation/algokit-utils/types/app-arc56'
import { getABIEncodedValue } from '@algorandfoundation/algokit-utils/types/app-arc56'
import algosdk from 'algosdk'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { APP_SPEC } from '@txnlab/zerosignal/escrow-client'

const ESCROW_APP_ID = 9999n

// One BoxDescriptor page the fake algod returns; `.do()` shifts the next one.
interface FakePage {
  boxes: Array<{ name: Uint8Array; value?: Uint8Array }>
  nextToken?: string
}

let pages: FakePage[] = []
let capturedPrefix: Uint8Array | undefined
let capturedInclude: string[] | undefined
let capturedAppId: bigint | number | undefined
let capturedNextTokens: Array<string | undefined> = []
let getBoxesCalls = 0

vi.mock('./escrow-app-id.ts', () => ({
  resolveEscrowAppId: () => ESCROW_APP_ID,
}))

// Fake algod: a chainable getApplicationBoxes builder that records what the
// helper asked for and replays the queued pages. getApplicationBoxes is invoked
// once per page (the helper rebuilds the request each pagination step), so
// `getBoxesCalls` == number of pages drained.
vi.mock('./algod.ts', () => ({
  getAlgodClient: () => ({
    getApplicationBoxes: (appId: bigint | number) => {
      getBoxesCalls++
      capturedAppId = appId
      const builder = {
        prefix(p: Uint8Array) {
          capturedPrefix = p
          return builder
        },
        include(...inc: string[]) {
          capturedInclude = inc
          return builder
        },
        next(token: string | undefined) {
          capturedNextTokens.push(token)
          return builder
        },
        do: async (): Promise<FakePage> => {
          const page = pages.shift()
          if (!page) throw new Error('fake algod: no more pages queued')
          return page
        },
      }
      return builder
    },
  }),
}))

// --- fixture encoding (real ARC-56 encode, so the helper's decode is exercised
// against genuine on-chain bytes, not a stub) ---

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length)
  out.set(a)
  out.set(b, a.length)
  return out
}

// Build a fully-populated struct value from its APP_SPEC field list, defaulting
// every field by type. Callers override the few fields they assert on, so we
// never hand-maintain the ~25-field record shape here.
function structDefault(structName: string): ABIStruct {
  const rec: ABIStruct = {}
  for (const f of APP_SPEC.structs[structName]) rec[f.name] = defaultForType(f.type)
  return rec
}

function defaultForType(type: StructField['type']): ABIStruct[string] {
  // ARC-56 allows an inline nested struct (StructField[]) as a field type.
  if (typeof type !== 'string') {
    const rec: ABIStruct = {}
    for (const f of type) rec[f.name] = defaultForType(f.type)
    return rec
  }
  if (type === 'address') return algosdk.encodeAddress(new Uint8Array(32))
  if (/^uint\d+$/.test(type)) return 0n
  let m = /^byte\[(\d+)\]$/.exec(type)
  if (m) return new Uint8Array(Number(m[1]))
  m = /^uint\d+\[(\d+)\]$/.exec(type)
  if (m) return Array.from({ length: Number(m[1]) }, () => 0n)
  if (APP_SPEC.structs[type]) return structDefault(type)
  throw new Error(`box-map-bulk.test: no default for ABI type ${type}`)
}

const OP_PREFIX = algosdk.base64ToBytes(APP_SPEC.state.maps.box.operators.prefix!)
const NODE_PREFIX = algosdk.base64ToBytes(APP_SPEC.state.maps.box.nodes.prefix!)

function operatorBox(id: bigint, owner: string, status: bigint): FakePage['boxes'][number] {
  const rec = structDefault('OperatorRecord')
  rec.owner = owner
  rec.status = status
  const keyBytes = getABIEncodedValue(id, 'uint64', APP_SPEC.structs)
  return {
    name: concat(OP_PREFIX, keyBytes),
    value: getABIEncodedValue(rec, 'OperatorRecord', APP_SPEC.structs),
  }
}

function nodeBox(operatorId: bigint, nodeId: bigint, signing: string): FakePage['boxes'][number] {
  const rec = structDefault('NodeRecord')
  rec.signing = signing
  const keyBytes = getABIEncodedValue({ operatorId, nodeId }, 'NodeKey', APP_SPEC.structs)
  return {
    name: concat(NODE_PREFIX, keyBytes),
    value: getABIEncodedValue(rec, 'NodeRecord', APP_SPEC.structs),
  }
}

beforeEach(() => {
  pages = []
  capturedPrefix = undefined
  capturedInclude = undefined
  capturedAppId = undefined
  capturedNextTokens = []
  getBoxesCalls = 0
})

describe('getBoxMapBulk', () => {
  it('decodes operator boxes and drains pagination across multiple pages', async () => {
    const ownerA = algosdk.encodeAddress(new Uint8Array(32).fill(0xa1))
    const ownerB = algosdk.encodeAddress(new Uint8Array(32).fill(0xb2))
    pages = [
      { boxes: [operatorBox(1n, ownerA, 1n)], nextToken: 'page2' },
      { boxes: [operatorBox(2n, ownerB, 2n)], nextToken: undefined },
    ]

    const { getBoxMapBulk } = await import('./box-map-bulk.ts')
    const map = await getBoxMapBulk('operators')

    expect([...map.keys()]).toEqual([1n, 2n]) // uint64 keys, prefix stripped
    expect(map.get(1n)?.owner).toBe(ownerA)
    expect(map.get(2n)?.owner).toBe(ownerB)
    expect(Number(map.get(2n)?.status)).toBe(2)

    // The win: one getApplicationBoxes call per page (2), not 1 + N per-box GETs.
    expect(getBoxesCalls).toBe(2)
    expect(capturedAppId).toBe(ESCROW_APP_ID)
    expect(capturedInclude).toEqual(['values'])
    expect(new TextDecoder().decode(capturedPrefix)).toBe('o:')
    // Cursor is threaded: first page has no token, second uses page 1's nextToken.
    expect(capturedNextTokens).toEqual([undefined, 'page2'])
  })

  it('decodes node boxes with the NodeKey struct key { operatorId, nodeId }', async () => {
    const signing = algosdk.encodeAddress(new Uint8Array(32).fill(0x5c))
    pages = [{ boxes: [nodeBox(5n, 2n, signing)], nextToken: undefined }]

    const { getBoxMapBulk } = await import('./box-map-bulk.ts')
    const map = await getBoxMapBulk('nodes')

    const [[key, value]] = [...map.entries()]
    expect(key).toEqual({ operatorId: 5n, nodeId: 2n })
    expect(value.signing).toBe(signing)
    expect(getBoxesCalls).toBe(1)
    expect(new TextDecoder().decode(capturedPrefix)).toBe('n:')
    expect(capturedNextTokens).toEqual([undefined]) // single page, no cursor follow-up
  })

  it('returns an empty map when the app has no matching boxes', async () => {
    pages = [{ boxes: [], nextToken: undefined }]
    const { getBoxMapBulk } = await import('./box-map-bulk.ts')
    expect((await getBoxMapBulk('operators')).size).toBe(0)
  })

  it('throws a clear error when a box comes back without a value (include=values unsupported)', async () => {
    // A name with no `value` is what an algod that ignored ?include=values returns.
    const keyBytes = getABIEncodedValue(1n, 'uint64', APP_SPEC.structs)
    pages = [{ boxes: [{ name: concat(OP_PREFIX, keyBytes) }], nextToken: undefined }]
    const { getBoxMapBulk } = await import('./box-map-bulk.ts')
    await expect(getBoxMapBulk('operators')).rejects.toThrow(/include=values/)
  })
})
