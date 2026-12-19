import { isPlain } from '@reduxjs/toolkit'

// BigInt rides on every assistant message's `model.operatorId` and through
// assistantMessageStarted payloads. Treat it as a serializable scalar across
// the board rather than path-listing every state slot and action that may
// carry one. Test stores use this too, or Redux warns on every operator id.
export const serializableCheck = {
  isSerializable: (v: unknown): boolean => typeof v === 'bigint' || isPlain(v),
}
