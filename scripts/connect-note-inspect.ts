/*
 * Copyright (c) 2026. TxnLab Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

// Opens the note a ZeroSignal Connect approval put on chain, from the account's
// recovery phrase alone, and says which site it names and for what: a spending
// grant (version 2), or an account an earlier version gave the app, its "card"
// (version 1), which must then be the very card the note was sent to.
//
// WHAT IT PROVES. A note really on chain opens with keys derived from the
// phrase (the codec is the app's own: `dek.connect.note`, tag `aad:zs`, AAD
// bound to the grant's owner and escrow app, or to the card), so a later build
// can rebuild a user's app list from an indexer. A version 1 note's origin and
// generation must also derive its receiver's address, so the list names the
// cards the user actually funded.
//
// WHAT IT DOES NOT PROVE. Nothing reads notes back in the app yet; this is the
// check that it could. It says nothing about whether the grant is still there
// or the card still live, nor whether the app was ever handed the key. For a
// grant it prints the site's key on it, to compare with the grant's own keys.
// An unopened note is an answer, not a failure: any note on chain can be
// anyone's.
//
// IT ASSERTS NOTHING, like `tee:inspect`: every finding is reported, none is a
// failure. Exit 0 = an answer was obtained (opened or not), 2 = none could be
// (network, transaction not found, no note), 1 = the script crashed or was
// misused.
//
// RUN IT:
//
//   pnpm run connect:note <txid> [--indexer <url>] [--network testnet]
//
// The recovery phrase is read from stdin and never printed: typed at a muted
// prompt on a terminal, or piped in. It never touches argv. Only the txid goes
// to the indexer (default https://mainnet-idx.4160.nodely.dev; name one for
// another network).

import { ed25519 } from '@noble/curves/ed25519.js'
import { resolveNetwork } from '@txnlab/zerosignal'
import { xhdRootFromPhrase } from '@txnlab/zerosignal/accounts/xhd'
import algosdk from 'algosdk'
import { pathToFileURL } from 'node:url'

import { deriveAgeIdentityFromRootKey } from '../src/auth/age-identity'
import {
  openCardNote,
  openGrantNote,
  type CardNote,
  type GrantNote,
} from '../src/connect/fund-note'
import { deriveGrantKeySeed } from '../src/connect/grant-key'
import { ConnectDerivationError, deriveConnectSeed } from '../src/connect/seed'
import { createAgeCodec } from '../src/persistence/age-codec'

const DEFAULT_INDEXER = 'https://mainnet-idx.4160.nodely.dev'

export interface NoteTx {
  sender: string
  /** Null for an app call: a change of operators alone carries a grant's note. */
  receiver: string | null
  noteBytes: Uint8Array
}

/** The escrow a grant's note is bound to. */
export interface NoteDeployment {
  network: 'mainnet' | 'testnet'
  escrowAppId: bigint
}

export interface NoteFindings {
  senderIsOwnAccount: boolean
  opened: CardNote | GrantNote | null
  /** The address of the card, or of the site's key on the grant. */
  derived: string | null
  /** For a card's note; null for a grant's, whose receiver is the escrow. */
  matchesReceiver: boolean | null
}

/**
 * The pure part: what a note, its receiver and sender say, for the account
 * `rootKey` belongs to. Never throws for a note that does not open.
 */
export async function analyseNote(
  rootKey: Uint8Array,
  ownAddress: string,
  tx: NoteTx,
  deployment: NoteDeployment,
): Promise<NoteFindings> {
  const identity = deriveAgeIdentityFromRootKey(rootKey, 'dek.connect.note')
  const codec = await createAgeCodec(identity, { aadTag: 'aad:zs' })
  const { escrowAppId } = deployment
  const opened =
    (tx.receiver === null ? null : await openCardNote(tx.noteBytes, tx.receiver, codec)) ??
    (await openGrantNote(tx.noteBytes, { escrowAppId, owner: tx.sender }, codec))
  const findings: NoteFindings = {
    senderIsOwnAccount: tx.sender === ownAddress,
    opened,
    derived: null,
    matchesReceiver: null,
  }
  if (opened === null) return findings
  const isCard = 'generation' in opened
  // The note's reader checks a frozen grammar, not today's origin policy, so a
  // note can name an origin no key is derived for any more.
  let seed: Uint8Array
  try {
    seed = isCard
      ? deriveConnectSeed(rootKey, opened.origin, opened.generation)
      : deriveGrantKeySeed(rootKey, { ...deployment, origin: opened.origin }, opened.grantId)
  } catch (err) {
    if (!(err instanceof ConnectDerivationError)) throw err
    if (isCard) findings.matchesReceiver = false
    return findings
  }
  try {
    findings.derived = algosdk.encodeAddress(ed25519.getPublicKey(seed))
  } finally {
    seed.fill(0)
  }
  if (isCard) findings.matchesReceiver = findings.derived === tx.receiver
  return findings
}

/** The conclusion, in one line. */
export function conclusion(f: NoteFindings): string {
  if (f.opened === null) return 'restore check: this note does not open for this account'
  if (!('generation' in f.opened)) {
    const named = `the note names ${f.opened.origin} for grant ${f.opened.grantId}`
    return f.derived === null
      ? `restore check: ${named}, but that origin is not one a key can be derived for`
      : `restore check: ${named}, whose key for it is ${f.derived}`
  }
  const named = `the note names ${f.opened.origin} generation ${f.opened.generation}`
  if (f.derived === null)
    return `restore check: ${named}, but that origin is not one a card can be derived for`
  return f.matchesReceiver
    ? `restore check: ${named}, and that derives the card it was sent to`
    : `restore check: ${named}, but that derives ${f.derived}, not the receiver`
}

/** The ASCII age header: every line up to and including the MAC line. */
export function ageHeaderLines(note: Uint8Array): string[] {
  const lines: string[] = []
  let start = 0
  for (let i = 0; i < note.length; i++) {
    if (note[i] !== 0x0a) continue
    const line = new TextDecoder('latin1').decode(note.subarray(start, i))
    lines.push(line)
    if (line.startsWith('--- ')) return lines
    start = i + 1
    if (lines.length > 32) break
  }
  return lines
}

export function normalisePhrase(raw: string): string[] {
  return raw.trim().split(/\s+/).filter(Boolean)
}

/** The phrase from stdin: a muted prompt on a terminal, or a pipe. Never echoed. */
export async function readPhrase(): Promise<string> {
  if (!process.stdin.isTTY) {
    const chunks: Buffer[] = []
    for await (const c of process.stdin) chunks.push(c as Buffer)
    const all = Buffer.concat(chunks)
    try {
      return all.toString('utf8')
    } finally {
      // The string cannot be wiped; the buffers that held the phrase can.
      for (const c of chunks) c.fill(0)
      all.fill(0)
    }
  }
  process.stderr.write('Recovery phrase (24 words, hidden): ')
  return new Promise((resolve, reject) => {
    let line = ''
    const stdin = process.stdin
    const finish = () => {
      stdin.setRawMode(false)
      stdin.pause()
      stdin.removeListener('data', onData)
      process.stderr.write('\n')
    }
    const onData = (chunk: Buffer) => {
      for (const ch of chunk.toString('utf8')) {
        if (ch === '\r' || ch === '\n') {
          finish()
          resolve(line)
          return
        }
        if (ch === '\u0003') {
          finish()
          reject(new Error('interrupted'))
          return
        }
        if (ch === '\u007f' || ch === '\b') line = line.slice(0, -1)
        else line += ch
      }
    }
    stdin.setRawMode(true)
    stdin.resume()
    stdin.on('data', onData)
  })
}

interface IndexerTx {
  sender: string
  note?: string
  group?: string
  'tx-type': string
  'confirmed-round'?: number
  'payment-transaction'?: { receiver: string }
  'asset-transfer-transaction'?: { receiver: string }
}

class NoAnswer extends Error {}

async function fetchTx(indexer: string, txid: string): Promise<IndexerTx> {
  const url = `${indexer.replace(/\/+$/, '')}/v2/transactions/${encodeURIComponent(txid)}`
  let res: Response
  try {
    res = await fetch(url)
  } catch (err) {
    throw new NoAnswer(`indexer unreachable: ${err instanceof Error ? err.message : String(err)}`)
  }
  if (res.status === 404) throw new NoAnswer(`transaction ${txid} not found`)
  if (!res.ok) throw new NoAnswer(`indexer answered ${res.status}`)
  const body = (await res.json()) as { transaction?: IndexerTx }
  if (!body.transaction) throw new NoAnswer(`transaction ${txid} not found`)
  return body.transaction
}

async function run(): Promise<number> {
  const args = process.argv.slice(2)
  let indexer = DEFAULT_INDEXER
  let network = 'mainnet'
  let txid: string | undefined
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--indexer') indexer = args[++i] ?? ''
    else if (args[i] === '--network') network = args[++i] ?? ''
    else if (!txid) txid = args[i]
  }
  if (!txid || !indexer || (network !== 'mainnet' && network !== 'testnet')) {
    console.error(
      'usage: pnpm run connect:note <txid> [--indexer <url>] [--network mainnet|testnet]',
    )
    console.error('       the 24-word recovery phrase is read from stdin, never printed')
    return 1
  }

  const words = normalisePhrase(await readPhrase())
  if (words.length !== 24) {
    console.error(`the recovery phrase must be 24 words (got ${words.length})`)
    return 1
  }

  let rootKey: Uint8Array | undefined
  try {
    // The worker's own recovery derivation (src/auth/worker-protocol.ts).
    let publicKey: Uint8Array
    try {
      ;({ rootKey, publicKey } = await xhdRootFromPhrase(words.join(' ')))
    } catch {
      console.error('that is not a valid recovery phrase')
      return 1
    }
    const ownAddress = algosdk.encodeAddress(publicKey)

    const tx = await fetchTx(indexer, txid)
    const receiver =
      tx['payment-transaction']?.receiver ?? tx['asset-transfer-transaction']?.receiver ?? null
    console.log(`type:      ${tx['tx-type']}`)
    console.log(`round:     ${tx['confirmed-round'] ?? 'unconfirmed'}`)
    console.log(`group:     ${tx.group ?? 'none'}`)
    console.log(`sender:    ${tx.sender}`)
    console.log(`receiver:  ${receiver ?? 'none (not a payment or asset transfer)'}`)
    const noteBytes = tx.note ? new Uint8Array(Buffer.from(tx.note, 'base64')) : new Uint8Array(0)
    console.log(`note:      ${noteBytes.length} bytes`)
    if (noteBytes.length === 0) {
      console.log('there is no note on this transaction')
      return 2
    }
    for (const line of ageHeaderLines(noteBytes)) console.log(`  | ${line}`)

    const { escrowAppId } = resolveNetwork({ network })
    const f = await analyseNote(
      rootKey,
      ownAddress,
      { sender: tx.sender, receiver, noteBytes },
      { network, escrowAppId },
    )
    console.log(
      `sender is this phrase's account (${ownAddress}): ${f.senderIsOwnAccount ? 'yes' : 'no'}`,
    )
    if (f.opened) {
      console.log(`origin:     ${f.opened.origin}`)
      if ('generation' in f.opened) console.log(`generation: ${f.opened.generation}`)
      else console.log(`grant:      ${f.opened.grantId}`)
      console.log(`derived:    ${f.derived}`)
    }
    console.log(conclusion(f))
    return 0
  } catch (err) {
    if (err instanceof NoAnswer) {
      console.error(err.message)
      return 2
    }
    throw err
  } finally {
    rootKey?.fill(0)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run().then(
    (code) => process.exit(code),
    (err: unknown) => {
      console.error('connect-note-inspect crashed:', err instanceof Error ? err.message : err)
      process.exit(1)
    },
  )
}
