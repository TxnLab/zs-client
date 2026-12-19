import type { Dispatch, UnknownAction } from '@reduxjs/toolkit'
import { hydrate, type EncryptionCodec } from '../../persistence/index.ts'
import { hydrationFailed, hydrationStarted, hydrationSucceeded } from './slice.ts'

export async function runHydration(
  dispatch: Dispatch<UnknownAction>,
  codec: EncryptionCodec,
): Promise<void> {
  dispatch(hydrationStarted())
  try {
    const result = await hydrate(codec)
    dispatch(hydrationSucceeded(result))
  } catch (err) {
    dispatch(hydrationFailed(`Failed to load saved conversations: ${String(err)}`))
  }
}
