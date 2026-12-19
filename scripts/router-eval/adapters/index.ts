// Adapter registry: dataset source id -> adapter. Every adapter has the same
// signature `(localPath, { limit? }) => Promise<EvalRecord[]>`, takes only
// user-authored text, and assigns the route label. `ingest.ts` looks adapters
// up by the `source` field in the datasets config.

import type { EvalRecord } from '../types.ts'
import { adaptGsm8k } from './gsm8k.ts'
import { adaptMbpp } from './mbpp.ts'
import { adaptMagicBrush } from './magicbrush.ts'
import { adaptSynthetic } from './synthetic.ts'
import { adaptDiffusionDb } from './diffusiondb.ts'
import { adaptAurora } from './aurora.ts'
import { adaptLexica } from './lexica.ts'
import { adaptWildChat } from './wildchat.ts'

export type Adapter = (path: string, opts: { limit?: number }) => Promise<EvalRecord[]>

export const ADAPTERS: Record<string, Adapter> = {
  // First-cut (clean, free-labelled or self-generated)
  gsm8k: adaptGsm8k,
  mbpp: adaptMbpp,
  magicbrush: adaptMagicBrush,
  synthetic: adaptSynthetic,
  // Second-pass (scale; stratified sampling) + eval-only cross-check
  wildchat: adaptWildChat,
  diffusiondb: adaptDiffusionDb,
  aurora: adaptAurora,
  lexica: adaptLexica,
}
