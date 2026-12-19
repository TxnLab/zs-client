// Static loader for the exemplar JSON files. The JSON shape is small
// enough to ship as a synchronous import — Vite resolves the import via
// the `?json` loader and the bundle picks up tree-shakable JSON modules.
// Total weight is a few KB; the lazy weight is the model, not the
// exemplars.
//
// Adding a new route is a config + JSON drop: extend `Route`, add a
// new file under exemplars/, and add the import here. No router code
// changes.

import type { Route } from '../config/routes.ts'
import textGeneral from './text-general.json' with { type: 'json' }
import textCode from './text-code.json' with { type: 'json' }
import textReasoning from './text-reasoning.json' with { type: 'json' }
import imageGenerationNew from './image-generation-new.json' with { type: 'json' }
import imageGenerationEdit from './image-generation-edit.json' with { type: 'json' }

export interface ExemplarSet {
  route: Route
  prompts: string[]
}

const ALL: readonly ExemplarSet[] = [
  textGeneral as ExemplarSet,
  textCode as ExemplarSet,
  textReasoning as ExemplarSet,
  imageGenerationNew as ExemplarSet,
  imageGenerationEdit as ExemplarSet,
]

export function getExemplarSets(): readonly ExemplarSet[] {
  return ALL
}

/** Stable, fast-and-cheap content hash of the exemplar set — drives the
 *  /dev/router "exemplar-set hash" display so a tester can confirm
 *  embeddings are derived from the version they think. djb2 is fine for
 *  this; we're not cryptographically gating anything. */
export function getExemplarSetHash(): string {
  let h = 5381 >>> 0
  for (const set of ALL) {
    for (const p of set.prompts) {
      for (let i = 0; i < p.length; i++) {
        h = ((h << 5) + h + p.charCodeAt(i)) >>> 0
      }
      h = ((h << 5) + h + 124) >>> 0 // route boundary
    }
  }
  return h.toString(16).padStart(8, '0')
}
