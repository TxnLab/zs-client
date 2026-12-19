# Exemplars

The `*.json` files in this directory are the human-readable, editable source of
truth for the auto-mode router's reference prompts. They are loaded by the
runtime via `index.ts` for hashing and by `scripts/precompute-exemplars.ts` at
build time for embedding.

## Derived artefacts (committed)

- `precomputed.bin` — packed `Float32Array` of shape `[totalExemplars,
  embeddingDim]`, all routes concatenated in route order. Currently
  `207 × 384 = 79,488` floats / `317,952` bytes for
  `Xenova/all-MiniLM-L6-v2`.
- `precomputed.json` — manifest pinning the model id, pooling/normalize
  config, embedding dim, total exemplar count, and per-route `{ offset, count }`
  slice descriptors.

`EmbeddingRouter` loads these at startup and uses them directly as the
nearest-exemplar comparison vectors. Without them the router throws on
initialisation; there is no runtime-embedding fallback path.

## Regeneration workflow

Whenever you edit an exemplar JSON (add/remove/rephrase a prompt, swap the
embedding model in `src/router/config/model.config.ts`, etc.):

```sh
pnpm gen:exemplars
```

Commit the JSON change and the regenerated `precomputed.{bin,json}` in the
same commit. The runtime's `modelId` check will refuse to start if the
manifest disagrees with `MODEL_CONFIG.embeddingModelId`, so a missed
regeneration after a model swap fails loudly rather than silently.

CI does not (yet) verify that the binaries are in sync with the JSONs — that's
a possible later follow-up. For now, regeneration is developer-responsibility.
