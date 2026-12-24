// @vitest-environment node
import { addSetTombstone } from '@txnlab/zerosignal'
import { tombstoneBoxKey } from '@txnlab/zs-proto/escrow'
import algosdk from 'algosdk'
import { describe, expect, it } from 'vitest'

import { tombstoneSetAllowed } from './tombstone-rule'

const TOMBSTONE_KEY = new Uint8Array(32).map((_, i) => (i * 7 + 3) & 0xff)
const MAIN_KEY = new Uint8Array(32).map((_, i) => (i * 11 + 5) & 0xff)
const OTHER_KEY = new Uint8Array(32).fill(9)
const TOMBSTONE = algosdk.encodeAddress(TOMBSTONE_KEY)
const MAIN = algosdk.encodeAddress(MAIN_KEY)
const OTHER = algosdk.encodeAddress(OTHER_KEY)

const APP_ID = 3_210_789_456n
const OTHER_APP_ID = 1_002_541_853n

// Written out, as the rule writes it: a value derived here from the method
// signature would agree with a rule that derived it the same wrong way.
const SELECTOR = [0x89, 0x4d, 0x75, 0x0c]
const SET_TOMBSTONE = algosdk.ABIMethod.fromSignature('setTombstone(pay)void')

const b64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0))
// The networks' own genesis, so the accepted bytes are the ones a real revoke signs.
const MAINNET_HASH = b64('wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8=')
const TESTNET_HASH = b64('SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI=')
const MAINNET_ID = 'mainnet-v1.0'

interface Over {
  firstValid?: bigint
  lastValid?: bigint
  genesisID?: string
  genesisHash?: Uint8Array
  appId?: bigint
  sender?: string
  fee?: bigint
  onComplete?: algosdk.OnApplicationComplete
  boxes?: algosdk.BoxReference[]
  access?: algosdk.ResourceReference[]
  appAccounts?: string[]
  appForeignApps?: bigint[]
  appForeignAssets?: bigint[]
  note?: Uint8Array
  lease?: Uint8Array
  rekeyTo?: string
  rejectVersion?: bigint
  approvalProgram?: Uint8Array
  clearProgram?: Uint8Array
}

function params(over: Over): algosdk.SuggestedParams {
  const firstValid = over.firstValid ?? 67_543_198n
  return {
    fee: over.fee ?? 0n,
    flatFee: true,
    firstValid,
    lastValid: over.lastValid ?? firstValid + 10n,
    genesisID: 'genesisID' in over ? over.genesisID : MAINNET_ID,
    genesisHash: over.genesisHash ?? MAINNET_HASH,
    minFee: 1000,
  }
}

// Written out, as the rule writes it: `r` and the key.
const boxNameOf = (key: Uint8Array) => Uint8Array.of(0x72, ...key)
const ownBox = (): algosdk.BoxReference => ({ appIndex: 0, name: boxNameOf(TOMBSTONE_KEY) })
const empty = (count: number): algosdk.BoxReference[] =>
  Array.from({ length: count }, () => ({ appIndex: 0, name: new Uint8Array() }))

/** The payment main makes ahead of the call: its ABI `pay` argument. */
function mbrPayment(over: Over): algosdk.Transaction {
  return algosdk.makePaymentTxnWithSuggestedParamsFromObject({
    sender: MAIN,
    receiver: algosdk.getApplicationAddress(over.appId ?? APP_ID),
    amount: 15_700n,
    suggestedParams: { ...params(over), fee: 3_000n },
  })
}

/**
 * The call as the app sends it: the SDK's `addSetTombstone`, which the kill
 * group (./revoke-group) builds its record with. It takes only the call's
 * params and its app, so only those can vary here.
 */
function sdkCall(over: SdkOver = {}): Uint8Array {
  const signer = algosdk.makeEmptyTransactionSigner()
  const atc = new algosdk.AtomicTransactionComposer()
  addSetTombstone(atc, {
    appId: over.appId ?? APP_ID,
    sender: TOMBSTONE,
    signer,
    suggestedParams: params(over),
    payment: {
      sender: MAIN,
      signer,
      amount: 15_700n,
      suggestedParams: { ...params(over), fee: 3_000n },
    },
  })
  const group = atc.buildGroup()
  return group[group.length - 1].txn.bytesToSign()
}

type SdkOver = Pick<
  Over,
  'firstValid' | 'lastValid' | 'genesisID' | 'genesisHash' | 'appId' | 'fee'
>
const SDK_FIELDS = new Set(['firstValid', 'lastValid', 'genesisID', 'genesisHash', 'appId', 'fee'])

/**
 * The call with `over`: from the SDK's builder whenever it can build it, so
 * every call the rule accepts below is one the app really sends, and by hand
 * for the shapes the builder cannot make, which the rule must refuse.
 */
function call(over: Over = {}): Uint8Array {
  return Object.keys(over).every((field) => SDK_FIELDS.has(field)) ? sdkCall(over) : handBuilt(over)
}

/** algosdk's method call after its payment, field by field as the SDK's builder sets them. */
function handBuilt(over: Over = {}): Uint8Array {
  const signer = algosdk.makeEmptyTransactionSigner()
  const atc = new algosdk.AtomicTransactionComposer()
  atc.addMethodCall({
    appID: over.appId ?? APP_ID,
    method: SET_TOMBSTONE,
    methodArgs: [{ txn: mbrPayment(over), signer }],
    sender: over.sender ?? TOMBSTONE,
    suggestedParams: params(over),
    onComplete: over.onComplete,
    boxes: over.access ? undefined : (over.boxes ?? [ownBox(), ...empty(4)]),
    access: over.access,
    appAccounts: over.appAccounts,
    appForeignApps: over.appForeignApps,
    appForeignAssets: over.appForeignAssets,
    note: over.note,
    lease: over.lease,
    rekeyTo: over.rekeyTo,
    rejectVersion: over.rejectVersion,
    approvalProgram: over.approvalProgram,
    clearProgram: over.clearProgram,
    signer,
  })
  const group = atc.buildGroup()
  return group[group.length - 1].txn.bytesToSign()
}

/** The same call built field by field, for the shapes a method call cannot take. */
function raw(fields: { appArgs?: Uint8Array[]; grouped?: boolean } = {}): Uint8Array {
  const txn = algosdk.makeApplicationNoOpTxnFromObject({
    sender: TOMBSTONE,
    appIndex: APP_ID,
    appArgs: fields.appArgs ?? [Uint8Array.from(SELECTOR)],
    boxes: [ownBox(), ...empty(4)],
    suggestedParams: params({}),
  })
  if (fields.grouped === false) return txn.bytesToSign()
  return algosdk.assignGroupID([mbrPayment({}), txn])[1].bytesToSign()
}

const allowed = (message: Uint8Array, genesisHash: Uint8Array | null = MAINNET_HASH) =>
  tombstoneSetAllowed(message, TOMBSTONE_KEY, APP_ID, genesisHash)

// Byte offsets of a value inside the canonical encoding, found by its key.
function indexAfterKey(message: Uint8Array, name: string): number {
  const needle = [0xa0 | name.length, ...Array.from(name, (c) => c.charCodeAt(0))]
  for (let i = 0; i + needle.length <= message.length; i++) {
    if (needle.every((b, j) => message[i + j] === b)) return i + needle.length
  }
  throw new Error(`no key ${name}`)
}

describe('the setTombstone selector', () => {
  it('is the one algosdk computes for setTombstone(pay)void', () => {
    expect(Array.from(SET_TOMBSTONE.getSelector())).toEqual(SELECTOR)
  })

  it('is the only app arg of the call the SDK builds', () => {
    const message = call()
    const at = indexAfterKey(message, 'apaa')
    expect(Array.from(message.slice(at, at + 7))).toEqual([0x91, 0xc4, 0x04, ...SELECTOR])
  })

  // The rule writes the box name by hand, as it imports nothing.
  it('names the box the protocol names, r and the key', () => {
    const message = call()
    const at = indexAfterKey(message, 'n')
    expect(Array.from(message.slice(at, at + 2))).toEqual([0xc4, 33])
    expect(message.slice(at + 2, at + 35)).toEqual(boxNameOf(TOMBSTONE_KEY))
    expect(tombstoneBoxKey(TOMBSTONE)).toEqual(boxNameOf(TOMBSTONE_KEY))
    expect(allowed(message)).toBe(true)
  })

  // The SDK's number, which the rule writes by hand too: a release that
  // changes it fails here rather than when someone switches an app off.
  it('is followed by four empty box references', () => {
    const message = call()
    expect(message[indexAfterKey(message, 'apbx')]).toBe(0x95)
    const at = indexAfterKey(message, 'n') + 35
    expect(Array.from(message.slice(at, at + 9))).toEqual([
      0x80,
      0x80,
      0x80,
      0x80,
      0xa4,
      0x61,
      0x70,
      0x69,
      0x64, // four empty maps, then `apid`
    ])
  })
})

// The rule signs only bytes identical to its own rebuild, so each call it
// accepts here is one its rebuild matched byte for byte.
describe('tombstoneSetAllowed accepts the call the SDK’s addSetTombstone builds', () => {
  // The refusals below vary a hand-built call. It must start as exactly what
  // the SDK builds, or they would be refusing some other transaction.
  it.each<[string, SdkOver]>([
    ['as it stands', {}],
    ['without a genesis id', { genesisID: undefined }],
    ['on another app', { appId: OTHER_APP_ID }],
    ['on testnet', { genesisHash: TESTNET_HASH, genesisID: 'testnet-v1.0' }],
    ['in another window', { firstValid: 255n, lastValid: 256n }],
  ])('which is byte for byte the hand-built call, %s', (_name, over) => {
    expect(sdkCall(over)).toEqual(handBuilt(over))
  })

  it('on mainnet, grouped, naming the genesis id', () => {
    const message = call()
    expect(Array.from(message.slice(0, 3))).toEqual([0x54, 0x58, 0x8a])
    expect(allowed(message)).toBe(true)
  })

  it('without a genesis id', () => {
    const message = call({ genesisID: undefined })
    expect(message[2]).toBe(0x89)
    expect(allowed(message)).toBe(true)
  })

  it('built field by field, byte for byte as the method call', () => {
    expect(raw()).toEqual(call())
  })

  it('with a genesis id long enough to need str8', () => {
    const message = call({ genesisID: 'x'.repeat(40) })
    expect(message[indexAfterKey(message, 'gen')]).toBe(0xd9)
    expect(allowed(message)).toBe(true)
  })

  // Each boundary is where msgpack moves to a wider integer.
  it.each([
    [1n, 1n],
    [127n, 128n],
    [128n, 255n],
    [255n, 256n],
    [65_535n, 65_536n],
    [0xffff_ffffn, 0x1_0000_0000n],
    [0x1_0000_0000n, 0x1_0000_000an],
    [67_543_198n, 67_543_208n],
  ])('with first valid %s and last valid %s', (firstValid, lastValid) => {
    expect(allowed(call({ firstValid, lastValid }))).toBe(true)
    expect(allowed(call({ firstValid, lastValid, genesisID: undefined }))).toBe(true)
  })

  it.each([
    1n,
    0x7fn,
    0x80n,
    0xffn,
    0x100n,
    0xffffn,
    0x1_0000n,
    0xffff_ffffn,
    0x1_0000_0000n,
    2n ** 64n - 1n,
  ])('on app %s', (appId) => {
    for (const genesisID of [MAINNET_ID, undefined]) {
      const message = call({ appId, genesisID })
      expect(tombstoneSetAllowed(message, TOMBSTONE_KEY, appId, MAINNET_HASH)).toBe(true)
      // The same bytes, with the app id the worker holds one off.
      expect(tombstoneSetAllowed(message, TOMBSTONE_KEY, appId - 1n || 2n, MAINNET_HASH)).toBe(
        false,
      )
    }
  })

  it('on testnet, when the worker pins testnet', () => {
    const message = call({ genesisID: 'testnet-v1.0', genesisHash: TESTNET_HASH })
    expect(allowed(message, TESTNET_HASH)).toBe(true)
  })

  // Localnet's genesis changes with every reset, so there is nothing to pin.
  it('with any genesis hash when the worker pins none', () => {
    expect(allowed(call(), null)).toBe(true)
    expect(allowed(call({ genesisHash: TESTNET_HASH }), null)).toBe(true)
    expect(
      allowed(call({ genesisID: 'dockernet-v1', genesisHash: new Uint8Array(32).fill(7) }), null),
    ).toBe(true)
  })
})

// Past 2^53 a reader that went through a JS number would round: these pin
// that both rounds are read and compared as exact integers. Each change of one
// byte moves a round by one, to a window that ends before it starts, which
// only an exact comparison can see: a rounded one reads both ends as equal.
describe('tombstoneSetAllowed, rounds past 2^53', () => {
  const lowByteOf = (message: Uint8Array, name: string) => indexAfterKey(message, name) + 8

  it('accepts 2^53+1 exactly, and refuses a first round one byte later than the last', () => {
    const firstValid = 2n ** 53n + 1n
    const lastValid = firstValid + 10n
    const message = call({ firstValid, lastValid })
    expect(message[indexAfterKey(message, 'fv')]).toBe(0xcf)
    expect(allowed(message)).toBe(true)
    const late = message.slice()
    late[lowByteOf(message, 'fv')] += 11 // 2^53 + 12, one past the last round
    expect(allowed(late)).toBe(false)
  })

  it('accepts a last round of 2^64-1 exactly, and refuses it one byte lower than the first', () => {
    const lastValid = 2n ** 64n - 1n
    const firstValid = lastValid - 10n
    const message = call({ firstValid, lastValid })
    const at = indexAfterKey(message, 'lv')
    expect(Array.from(message.slice(at, at + 9))).toEqual([
      0xcf, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
    ])
    expect(allowed(message)).toBe(true)
    const early = message.slice()
    early[lowByteOf(message, 'lv')] -= 11 // 2^64 - 12, one before the first round
    expect(allowed(early)).toBe(false)
  })
})

describe('tombstoneSetAllowed, the genesis id', () => {
  // str8 holds 255 bytes at most; a 256-byte id needs str16, which the rule
  // never reads. No network's id comes near either.
  it('accepts 255 bytes as str8', () => {
    const message = call({ genesisID: 'g'.repeat(255) })
    const at = indexAfterKey(message, 'gen')
    expect(Array.from(message.slice(at, at + 2))).toEqual([0xd9, 255])
    expect(allowed(message)).toBe(true)
  })

  it('refuses 256 bytes', () => {
    const message = call({ genesisID: 'g'.repeat(256) })
    const at = indexAfterKey(message, 'gen')
    expect(Array.from(message.slice(at, at + 3))).toEqual([0xda, 0x01, 0x00])
    expect(allowed(message)).toBe(false)
  })

  // msgpack's fixstr holds 31 bytes at most; a 32-byte id needs str8.
  it('accepts 31 bytes as a fixstr, and refuses them as str8', () => {
    const message = call({ genesisID: 'g'.repeat(31) })
    const at = indexAfterKey(message, 'gen')
    expect(message[at]).toBe(0xbf)
    expect(allowed(message)).toBe(true)
    const wide = new Uint8Array([...message.slice(0, at), 0xd9, 31, ...message.slice(at + 1)])
    expect(allowed(wide)).toBe(false)
  })

  it('accepts 32 bytes as str8, and refuses them in the fixstr form', () => {
    const message = call({ genesisID: 'g'.repeat(32) })
    const at = indexAfterKey(message, 'gen')
    expect(Array.from(message.slice(at, at + 2))).toEqual([0xd9, 32])
    expect(allowed(message)).toBe(true)
    // 0xa0 | 32 is 0xc0, msgpack's nil: no fixstr can say 32.
    const narrow = new Uint8Array([...message.slice(0, at), 0xa0 | 32, ...message.slice(at + 2)])
    expect(allowed(narrow)).toBe(false)
  })

  it('refuses str8 for an id short enough for a fixstr', () => {
    const message = call()
    const at = indexAfterKey(message, 'gen')
    expect(message[at]).toBe(0xa0 | MAINNET_ID.length)
    const wide = new Uint8Array([
      ...message.slice(0, at),
      0xd9,
      MAINNET_ID.length,
      ...message.slice(at + 1),
    ])
    expect(allowed(wide)).toBe(false)
  })

  it('refuses an empty id', () => {
    const message = call()
    const at = indexAfterKey(message, 'gen')
    const empty = new Uint8Array([
      ...message.slice(0, at),
      0xa0,
      ...message.slice(at + 1 + MAINNET_ID.length),
    ])
    expect(allowed(empty)).toBe(false)
  })
})

describe('tombstoneSetAllowed refuses', () => {
  const update = {
    approvalProgram: new Uint8Array([0x0a, 0x81, 0x01]),
    clearProgram: new Uint8Array([0x0a, 0x81, 0x01]),
  }

  it.each([
    ['another app', { appId: OTHER_APP_ID }],
    ['OptIn', { onComplete: algosdk.OnApplicationComplete.OptInOC }],
    ['CloseOut', { onComplete: algosdk.OnApplicationComplete.CloseOutOC }],
    ['ClearState', { onComplete: algosdk.OnApplicationComplete.ClearStateOC }],
    [
      'UpdateApplication',
      { onComplete: algosdk.OnApplicationComplete.UpdateApplicationOC, ...update },
    ],
    ['DeleteApplication', { onComplete: algosdk.OnApplicationComplete.DeleteApplicationOC }],
    ['a fee', { fee: 1000n }],
    ['a rekey', { rekeyTo: MAIN }],
    ['a note', { note: new Uint8Array([1]) }],
    ['a lease', { lease: new Uint8Array(32).fill(4) }],
    ['a reject version', { rejectVersion: 1n }],
    ['an account reference', { appAccounts: [MAIN] }],
    ['an app reference', { appForeignApps: [OTHER_APP_ID] }],
    ['an asset reference', { appForeignAssets: [31_566_704n] }],
    ['no box reference', { boxes: [] }],
    ['the box with no empty reference after it', { boxes: [ownBox()] }],
    ['an empty reference too few', { boxes: [ownBox(), ...empty(3)] }],
    ['an empty reference too many', { boxes: [ownBox(), ...empty(5)] }],
    ['only empty references', { boxes: empty(5) }],
    ['the box after the empty references', { boxes: [...empty(4), ownBox()] }],
    ['the box twice', { boxes: [ownBox(), ownBox(), ...empty(3)] }],
    [
      'a second box in an empty reference’s place',
      { boxes: [ownBox(), ...empty(3), { appIndex: 0, name: boxNameOf(OTHER_KEY) }] },
    ],
    ['another key’s box', { boxes: [{ appIndex: 0, name: boxNameOf(OTHER_KEY) }, ...empty(4)] }],
    [
      'the box name under another prefix',
      { boxes: [{ appIndex: 0, name: Uint8Array.from([0x52, ...TOMBSTONE_KEY]) }, ...empty(4)] },
    ],
    [
      'the key alone as the box name',
      { boxes: [{ appIndex: 0, name: TOMBSTONE_KEY }, ...empty(4)] },
    ],
    [
      'the box on another app, by index',
      {
        appForeignApps: [OTHER_APP_ID],
        boxes: [{ appIndex: OTHER_APP_ID, name: boxNameOf(TOMBSTONE_KEY) }, ...empty(4)],
      },
    ],
    // The same reference in the access-list form (`al`) in place of `apbx`.
    ['the box in an access list', { access: [{ box: ownBox() }] }],
    ['a sender that is not the tombstone key', { sender: OTHER }],
    [
      'another key’s call for its own box',
      { sender: OTHER, boxes: [{ appIndex: 0, name: boxNameOf(OTHER_KEY) }, ...empty(4)] },
    ],
    ['the call on another network', { genesisID: 'testnet-v1.0', genesisHash: TESTNET_HASH }],
    ['another network’s hash under mainnet’s id', { genesisHash: TESTNET_HASH }],
  ] satisfies [string, Over][])('%s', (_name, over) => {
    expect(allowed(call(over))).toBe(false)
  })

  it('the access-list form, which the default build does not use', () => {
    const message = call({ access: [{ box: ownBox() }] })
    expect(() => indexAfterKey(message, 'apbx')).toThrow()
    expect(indexAfterKey(message, 'al')).toBeGreaterThan(0)
  })

  it('a box reference with an index', () => {
    const message = call({
      appForeignApps: [OTHER_APP_ID],
      boxes: [{ appIndex: OTHER_APP_ID, name: boxNameOf(TOMBSTONE_KEY) }, ...empty(4)],
    })
    const at = indexAfterKey(message, 'apbx')
    expect(Array.from(message.slice(at, at + 4))).toEqual([0x95, 0x82, 0xa1, 0x69]) // { i, n }
    expect(allowed(message)).toBe(false)
  })

  // algosdk writes an index only beside an app reference, and the rule refuses
  // that reference's own key before it reads the boxes. So the index is
  // written in by hand, `{ i: 1 }`, and nothing else differs.
  it.each([
    ['the key’s own box', (m: Uint8Array) => indexAfterKey(m, 'apbx') + 1, 0x81],
    ['the first empty reference', (m: Uint8Array) => indexAfterKey(m, 'n') + 35, 0x80],
    ['the last empty reference', (m: Uint8Array) => indexAfterKey(m, 'n') + 38, 0x80],
  ])('an app index in %s, and nothing else changed', (_name, offset, header) => {
    const message = call()
    const at = offset(message)
    expect(message[at]).toBe(header)
    const indexed = new Uint8Array([
      ...message.slice(0, at),
      header + 1,
      0xa1,
      0x69,
      0x01,
      ...message.slice(at + 1),
    ])
    expect(allowed(indexed)).toBe(false)
  })

  it('a second app arg', () => {
    expect(allowed(raw({ appArgs: [Uint8Array.from(SELECTOR), new Uint8Array([1])] }))).toBe(false)
  })

  it.each([
    [
      'another method’s selector',
      algosdk.ABIMethod.fromSignature('setTombstone()void').getSelector(),
    ],
    ['the selector one byte off', Uint8Array.from([0x89, 0x4d, 0x75, 0x0d])],
    ['no app arg', null],
  ])('%s', (_name, selector) => {
    expect(allowed(raw({ appArgs: selector === null ? [] : [selector] }))).toBe(false)
  })

  it('no group id', () => {
    expect(allowed(raw({ grouped: false }))).toBe(false)
  })

  it('a payment from the tombstone key to itself', () => {
    const pay = algosdk.makePaymentTxnWithSuggestedParamsFromObject({
      sender: TOMBSTONE,
      receiver: TOMBSTONE,
      amount: 0n,
      suggestedParams: params({}),
    })
    expect(allowed(algosdk.assignGroupID([mbrPayment({}), pay])[1].bytesToSign())).toBe(false)
  })

  it('the call for another tombstone key, or on another app', () => {
    const message = call()
    expect(tombstoneSetAllowed(message, OTHER_KEY, APP_ID, MAINNET_HASH)).toBe(false)
    expect(tombstoneSetAllowed(message, TOMBSTONE_KEY, OTHER_APP_ID, MAINNET_HASH)).toBe(false)
  })

  it('mainnet’s call when the worker pins testnet', () => {
    expect(allowed(call(), TESTNET_HASH)).toBe(false)
  })

  // App 0 is a create, which the canonical encoding writes by omitting
  // `apid`; these bytes write it out, as the rule's own rebuild would.
  it('an app id of 0, even in bytes built to match it', () => {
    const message = call({ appId: 5n })
    const at = indexAfterKey(message, 'apid')
    expect(message[at]).toBe(5)
    const zero = message.slice()
    zero[at] = 0
    expect(tombstoneSetAllowed(zero, TOMBSTONE_KEY, 0n, MAINNET_HASH)).toBe(false)
  })

  it.each([
    ['a negative app id', -1n],
    ['an app id past a u64', 2n ** 64n],
    ['an app id given as a number', Number(APP_ID)],
  ])('%s, without throwing', (_name, appId) => {
    const run = () =>
      tombstoneSetAllowed(call(), TOMBSTONE_KEY, appId as unknown as bigint, MAINNET_HASH)
    expect(run).not.toThrow()
    expect(run()).toBe(false)
  })

  // The worker hands over whatever it holds; a key it does not hold is a
  // refusal, never an exception out of the signing path.
  it.each([
    ['an undefined tombstone key', undefined],
    ['a null tombstone key', null],
    ['a 31-byte tombstone key', TOMBSTONE_KEY.slice(0, 31)],
    ['a 33-byte tombstone key', new Uint8Array(33)],
    ['the key as a plain array', Array.from(TOMBSTONE_KEY)],
  ])('%s, without throwing', (_name, key) => {
    const run = () =>
      tombstoneSetAllowed(call(), key as unknown as Uint8Array, APP_ID, MAINNET_HASH)
    expect(run).not.toThrow()
    expect(run()).toBe(false)
  })

  // Only an explicit null leaves `gh` free; a hash the worker failed to
  // produce must not read as "no fixed genesis".
  it.each([
    ['a 31-byte genesis hash', MAINNET_HASH.slice(0, 31)],
    ['an undefined genesis hash', undefined],
  ])('%s from the worker, without throwing', (_name, hash) => {
    const run = () =>
      tombstoneSetAllowed(call(), TOMBSTONE_KEY, APP_ID, hash as unknown as Uint8Array)
    expect(run).not.toThrow()
    expect(run()).toBe(false)
  })

  it('an app id encoded wider than it needs', () => {
    const message = call({ appId: 100n })
    const at = indexAfterKey(message, 'apid')
    expect(message[at]).toBe(100)
    const wide = new Uint8Array([...message.slice(0, at), 0xcc, 100, ...message.slice(at + 1)])
    expect(tombstoneSetAllowed(wide, TOMBSTONE_KEY, 100n, MAINNET_HASH)).toBe(false)
  })

  it('a first valid round encoded wider than it needs', () => {
    const message = call({ firstValid: 100n, lastValid: 110n })
    const at = indexAfterKey(message, 'fv')
    expect(message[at]).toBe(100)
    const wide = new Uint8Array([...message.slice(0, at), 0xcc, 100, ...message.slice(at + 1)])
    expect(allowed(wide)).toBe(false)
  })

  it('a last valid round encoded wider than it needs', () => {
    const message = call({ firstValid: 300n, lastValid: 310n })
    const at = indexAfterKey(message, 'lv')
    expect(Array.from(message.slice(at, at + 3))).toEqual([0xcd, 0x01, 0x36])
    const wide = new Uint8Array([
      ...message.slice(0, at),
      0xce,
      0,
      0,
      0x01,
      0x36,
      ...message.slice(at + 3),
    ])
    expect(allowed(wide)).toBe(false)
  })

  // The canonical bytes for the window, with the last round before the first.
  it('a last valid round before the first', () => {
    const message = call({ firstValid: 300n, lastValid: 310n })
    const at = indexAfterKey(message, 'lv')
    const early = message.slice()
    early[at + 2] = 0x2b // 299
    expect(allowed(early)).toBe(false)
  })

  it('a first valid round of 0, written out', () => {
    const message = call({ firstValid: 5n, lastValid: 10n })
    const at = indexAfterKey(message, 'fv')
    const zero = message.slice()
    zero[at] = 0
    expect(allowed(zero)).toBe(false)
  })

  // The reader checks the fixed prefix and stops at `lv`; everything after it
  // is covered only by the byte-for-byte comparison with the rebuild, to its
  // very last byte.
  it.each([
    ['the last', (m: Uint8Array) => m.length - 1],
    ['the first after the tag', () => 2],
    ['one inside the selector', (m: Uint8Array) => indexAfterKey(m, 'apaa') + 3],
    ['one inside the box name', (m: Uint8Array) => indexAfterKey(m, 'n') + 2 + 16],
    ['one inside the sender', (m: Uint8Array) => indexAfterKey(m, 'snd') + 2 + 16],
  ])('the call with only %s byte changed', (_name, offset) => {
    const message = call()
    expect(allowed(message)).toBe(true)
    const changed = message.slice()
    changed[offset(message)] ^= 0x01
    expect(allowed(changed)).toBe(false)
  })

  it('a trailing byte', () => {
    expect(allowed(new Uint8Array([...call(), 0]))).toBe(false)
  })

  it('the bytes without the TX tag', () => {
    expect(allowed(call().slice(2))).toBe(false)
  })

  it('another tag', () => {
    const message = call()
    message[1] = 0x59
    expect(allowed(message)).toBe(false)
  })

  it('an extra key the reader does not know', () => {
    const message = call()
    // `zz` sorts after `type`, so it goes last, and the map grows by one.
    const extra = new Uint8Array([0x54, 0x58, 0x8b, ...message.slice(3), 0xa2, 0x7a, 0x7a, 0x01])
    expect(allowed(extra)).toBe(false)
  })

  it('a map16 header for the same entries', () => {
    const message = call()
    const wide = new Uint8Array([0x54, 0x58, 0xde, 0x00, 0x0a, ...message.slice(3)])
    expect(allowed(wide)).toBe(false)
  })

  it('a header that claims no genesis id over one that has it', () => {
    const message = call()
    message[2] = 0x89
    expect(allowed(message)).toBe(false)
  })

  it.each([1, 3, 10, 40, 120])('the call cut %i bytes short', (cut) => {
    const message = call()
    expect(allowed(message.slice(0, message.length - cut))).toBe(false)
  })

  it.each([
    ['nothing', []],
    ['the tag alone', [0x54, 0x58]],
    ['the tag and a header', [0x54, 0x58, 0x8a]],
    ['the first key, its value cut', [0x54, 0x58, 0x8a, 0xa4, 0x61, 0x70, 0x61, 0x61, 0x91]],
  ])('%s, without throwing', (_name, bytes) => {
    expect(() => allowed(new Uint8Array(bytes))).not.toThrow()
    expect(allowed(new Uint8Array(bytes))).toBe(false)
  })
})
