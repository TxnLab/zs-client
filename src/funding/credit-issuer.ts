/**
 * The free-credit issuer's keys and its RSA, on `node:crypto`. Server-only.
 *
 * The master key is the issuer's Ed25519 key (`FREE_CREDIT_ISSUER_KEY`), whose
 * public half the cluster presets list; it signs nothing but day-key
 * certificates. Each (deployment, epoch) gets one 2048-bit RSA day key, which
 * blind-signs credits (RFC 9474, RSABSSA-SHA384-PSS-Deterministic), and which
 * {@link DayKeys} keeps in the KV sealed under a key derived from the master,
 * so a KV dump can't mint credits.
 *
 * The RSA runs here rather than in `@cloudflare/blindrsa-ts`, whose software
 * path is not constant-time: this signs for strangers over the network.
 */
import {
  createCipheriv,
  createDecipheriv,
  createPrivateKey,
  createPublicKey,
  generateKeyPair,
  hkdfSync,
  privateDecrypt,
  publicEncrypt,
  randomBytes,
  sign,
  constants,
  type KeyObject,
} from 'node:crypto'
import { promisify } from 'node:util'

import { dayKeyCertMessage, verifyDayKey, type DayKeyCert } from '@txnlab/zs-proto/freecredit'

import type { CreditStore } from './credit-store'

const generateRsa = promisify(generateKeyPair)

const DAY_KEY_BITS = 2048
const SEAL_INFO = 'zs-free-credit-day-key-seal-v1'
// A day key is asked for from just before its day starts until just after it
// ends, so three days outlives every request for it with room to spare.
export const DAY_KEY_TTL_SECONDS = 3 * 24 * 60 * 60

/** The issuer's master key, read from its PKCS#8 PEM. */
export interface IssuerMaster {
  readonly key: KeyObject
  /** The 32-byte Ed25519 public key, as presets name it. */
  readonly publicKey: Uint8Array
  /** The AES-256-GCM key day keys are sealed under in the KV. */
  readonly sealKey: Buffer
}

/** Reads the master key, refusing anything but an Ed25519 PKCS#8 private key. */
export function parseIssuerMaster(pem: string): IssuerMaster {
  let key: KeyObject
  try {
    key = createPrivateKey({ key: pem, format: 'pem' })
  } catch (e) {
    throw new Error(`free credit issuer key: ${(e as Error).message}`)
  }
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new Error('free credit issuer key: not an Ed25519 key')
  }
  const jwk = key.export({ format: 'jwk' })
  const seed = Buffer.from(jwk.d!, 'base64url')
  return {
    key,
    publicKey: new Uint8Array(Buffer.from(jwk.x!, 'base64url')),
    sealKey: Buffer.from(hkdfSync('sha256', seed, new Uint8Array(0), SEAL_INFO, 32)),
  }
}

/** One certified day key with its private half. */
export interface DaySigner {
  readonly cert: DayKeyCert
  readonly sk: KeyObject
  readonly pk: KeyObject
  readonly modulus: bigint
  /** The modulus size in bytes, which every blinded message and signature has. */
  readonly size: number
}

function b64(b: Uint8Array): string {
  return Buffer.from(b).toString('base64')
}

function bytesToBigInt(b: Uint8Array): bigint {
  return b.length === 0 ? 0n : BigInt('0x' + Buffer.from(b).toString('hex'))
}

function signerOf(cert: DayKeyCert, sk: KeyObject): DaySigner {
  const pk = createPublicKey(sk)
  const n = Buffer.from(pk.export({ format: 'jwk' }).n!, 'base64url')
  return { cert, sk, pk, modulus: bytesToBigInt(n), size: n.length }
}

/** Makes a day key for deployment and epoch and certifies it with the master key. */
export async function newDaySigner(
  master: IssuerMaster,
  deployment: Uint8Array,
  epoch: number,
): Promise<DaySigner> {
  const { privateKey } = await generateRsa('rsa', {
    modulusLength: DAY_KEY_BITS,
    publicExponent: 0x10001,
  })
  const spki = new Uint8Array(createPublicKey(privateKey).export({ type: 'spki', format: 'der' }))
  const sig = sign(null, dayKeyCertMessage(deployment, epoch, spki), master.key)
  const cert: DayKeyCert = {
    issuer: b64(master.publicKey),
    epoch,
    day_key: b64(spki),
    day_key_sig: b64(sig),
  }
  return signerOf(cert, privateKey)
}

interface Sealed {
  cert: DayKeyCert
  iv: string
  ct: string
  tag: string
}

// The slot is the AAD, so a sealed key moved to another deployment's or day's
// slot fails to open rather than being served for it.
function slotAad(deployment: Uint8Array, epoch: number): Buffer {
  return Buffer.from(`${Buffer.from(deployment).toString('hex')}:${epoch}`)
}

/** The day signer as the KV keeps it: the certificate, and the private key sealed. */
export function sealDaySigner(master: IssuerMaster, deployment: Uint8Array, s: DaySigner): string {
  const iv = randomBytes(12)
  const c = createCipheriv('aes-256-gcm', master.sealKey, iv)
  c.setAAD(slotAad(deployment, s.cert.epoch))
  const der = s.sk.export({ type: 'pkcs8', format: 'der' })
  const ct = Buffer.concat([c.update(der), c.final()])
  const out: Sealed = {
    cert: s.cert,
    iv: iv.toString('base64'),
    ct: ct.toString('base64'),
    tag: c.getAuthTag().toString('base64'),
  }
  return JSON.stringify(out)
}

/**
 * Opens a day signer sealDaySigner kept for this deployment and epoch, checking
 * that the master key certified it and that the private key is the certified one.
 */
export async function openDaySigner(
  master: IssuerMaster,
  deployment: Uint8Array,
  epoch: number,
  sealed: string,
): Promise<DaySigner> {
  const v = JSON.parse(sealed) as Sealed
  if (v.cert?.epoch !== epoch) throw new Error('free credit day key: stored for another epoch')
  const d = createDecipheriv('aes-256-gcm', master.sealKey, Buffer.from(v.iv, 'base64'), {
    authTagLength: 16,
  })
  d.setAAD(slotAad(deployment, epoch))
  d.setAuthTag(Buffer.from(v.tag, 'base64'))
  const der = Buffer.concat([d.update(Buffer.from(v.ct, 'base64')), d.final()])
  const sk = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' })
  await verifyDayKey([master.publicKey], deployment, v.cert)
  const spki = createPublicKey(sk).export({ type: 'spki', format: 'der' })
  if (!spki.equals(Buffer.from(v.cert.day_key, 'base64'))) {
    throw new Error('free credit day key: the private key is not the certified one')
  }
  return signerOf(v.cert, sk)
}

/** Whether blinded is a message s can sign: the modulus's length, and below it. */
export function signable(s: DaySigner, blinded: Uint8Array): boolean {
  return blinded.length === s.size && bytesToBigInt(blinded) < s.modulus
}

/**
 * RFC 9474's BlindSign: the raw RSA operation on one blinded message, then the
 * check that the signature opens back to it, so a faulty computation is never
 * sent (a faulted RSA signature can leak the key).
 */
export function blindSign(s: DaySigner, blinded: Uint8Array): Uint8Array {
  if (!signable(s, blinded))
    throw new Error('free credit: blinded message is not one this day key can sign')
  const sig = privateDecrypt({ key: s.sk, padding: constants.RSA_NO_PADDING }, blinded)
  let back: Buffer | undefined
  try {
    back = publicEncrypt({ key: s.pk, padding: constants.RSA_NO_PADDING }, sig)
  } catch {
    // A signature past the modulus fails here rather than comparing unequal.
  }
  if (!back?.equals(Buffer.from(blinded))) throw new Error('free credit: signature check failed')
  return new Uint8Array(sig)
}

/**
 * The day signers, one per deployment and epoch across every instance: kept in
 * the KV, made by whichever instance asks first, and cached here once read.
 */
export class DayKeys {
  private readonly cache = new Map<string, Promise<DaySigner>>()

  constructor(
    private readonly store: CreditStore,
    private readonly master: IssuerMaster,
    private readonly make: (deployment: Uint8Array, epoch: number) => Promise<DaySigner> = (d, e) =>
      newDaySigner(master, d, e),
  ) {}

  get(deployment: Uint8Array, epoch: number): Promise<DaySigner> {
    const issuer = Buffer.from(this.master.publicKey).toString('hex')
    const slot = `${issuer}:${Buffer.from(deployment).toString('hex')}:${epoch}`
    for (const k of this.cache.keys()) {
      if (Number(k.slice(k.lastIndexOf(':') + 1)) < epoch - 1) this.cache.delete(k)
    }
    let p = this.cache.get(slot)
    if (!p) {
      p = this.load(deployment, slot, epoch)
      this.cache.set(slot, p)
      p.catch(() => this.cache.delete(slot))
    }
    return p
  }

  private async load(deployment: Uint8Array, slot: string, epoch: number): Promise<DaySigner> {
    const stored = await this.store.getDayKey(slot)
    if (stored !== null) return openDaySigner(this.master, deployment, epoch, stored)
    const made = await this.make(deployment, epoch)
    if (
      await this.store.putDayKey(
        slot,
        sealDaySigner(this.master, deployment, made),
        DAY_KEY_TTL_SECONDS,
      )
    ) {
      return made
    }
    // Another instance stored one first; two keys for one day would get the
    // issuer barred, so this one is dropped.
    const winner = await this.store.getDayKey(slot)
    if (winner === null)
      throw new Error('free credit day key: lost the race, then found none stored')
    return openDaySigner(this.master, deployment, epoch, winner)
  }
}
