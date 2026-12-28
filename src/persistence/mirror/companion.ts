// A second thing the mirror carries beside the chats: one small file per
// device, for a feature that keeps something of its own the user's other
// devices should have. The feature decides what is in it and how two devices'
// files merge; this module owns where the file is and how it is sealed.
//
//   devices/<deviceId>/<dir>/data.age
//
// It is no `MirrorKind`: a chat record is one of many and is tracked by the
// push ledger and the folder index, and this is a whole small state, written
// again when it changes. `parseRelPath` returns null for the path, so the chat
// scan passes over it, in this build and in every earlier one, and
// `MIRROR_VERSION` stays where it is.

import type { EncryptionCodec } from '../codec.ts'
import { padUtf8, utf8Length } from '../pad-utf8.ts'
import type { MirrorBackend } from './backend.ts'
import { DEVICES_DIR, MIRROR_ROOT, deviceDir } from './paths.ts'

const COMPANION_FILE = 'data.age'

/** Lengths the plaintext is padded to, so a file's size says little of what is in it. */
const PAD_TO = 4096

export interface CompanionFiles {
  /** What each other device last wrote. One that is missing or won't open is left out. */
  readPeers(): Promise<string[]>
  /** What this device last wrote to this target; null when nothing that opens is there. */
  readOwn(): Promise<string | null>
  /** Rejects once the target is gone, so that nothing is taken for sent which wasn't. */
  writeOwn(text: string): Promise<void>
}

export interface MirrorCompanion {
  /** Its directory under each device's: letters only, and never reused for something else. */
  dir: string
  sync(files: CompanionFiles): Promise<void>
  /**
   * Whether it has something its last sync did not send, which another tab may
   * have saved. Asked on every timer tick, so it reads nothing off the target.
   */
  changed(): Promise<boolean>
}

// The writer is in the AAD, as it is for a chat record: a file moved into
// another device's directory doesn't open.
const companionAAD = (dir: string, deviceId: string) =>
  new TextEncoder().encode(`mirror:companion:v1:${deviceId}:${dir}`)

export function companionPath(deviceId: string, dir: string): string[] {
  return [...deviceDir(deviceId), dir, COMPANION_FILE]
}

export function companionFiles(
  ctx: {
    codec: EncryptionCodec
    backend: MirrorBackend
    deviceId: string
    /** False once the user has disconnected the target, which is then left alone. */
    live: () => boolean
  },
  dir: string,
): CompanionFiles {
  const read = async (deviceId: string): Promise<string | null> => {
    const bytes = await ctx.backend.readBinaryFile(companionPath(deviceId, dir))
    if (bytes === null) return null
    try {
      return (await ctx.codec.decrypt(bytes, companionAAD(dir, deviceId))).trimEnd()
    } catch {
      // Another profile's, or a file a sync client has copied only part of:
      // the whole one is read on a later pass.
      return null
    }
  }
  return {
    readPeers: async () => {
      const ids = await ctx.backend.listSubdirectories([MIRROR_ROOT, DEVICES_DIR])
      const found: string[] = []
      for (const id of ids) {
        if (id === ctx.deviceId) continue
        if (!ctx.live()) break
        const text = await read(id)
        if (text !== null) found.push(text)
      }
      return found
    },
    readOwn: () => read(ctx.deviceId),
    writeOwn: async (text) => {
      const padded = padUtf8(text, Math.ceil(utf8Length(text) / PAD_TO) * PAD_TO)
      const sealed = await ctx.codec.encrypt(padded, companionAAD(dir, ctx.deviceId))
      if (!ctx.live()) throw new Error('the target was disconnected')
      await ctx.backend.writeBinaryFile(companionPath(ctx.deviceId, dir), sealed)
    },
  }
}
