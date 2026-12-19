# Offline router-evaluation harness

Ingests labelled prompts, routes them through the **real** composite router
(`src/router/*`) on the authoritative web-side runtime, and emits the
(confidence, predicted-route, true-route) distributions the auto-mode router's
floor and cross-cluster questions need — without any telemetry or user data.

## Pipeline

```
adapters → hygiene + leakage guard → manifest      (ingest.ts, pure Node)
manifest → real getCompositeRouter() via Playwright → routed.json   (run.ts, ORT-Web)
routed.json → accuracy / histograms / band split → results/        (report.ts, pure Node)
```

Only `run.ts` touches a browser: it drives the dev-only `/dev/router-eval`
harness route (which exposes `window.__routerEval`) inside a Vite-served
headless Chromium page, so every routing number comes from the exact shipped
pipeline on ORT-Web. ORT-Node reads ~+0.016 hotter, so Node is never used to
produce a routing number — the leakage near-dup check uses Node embeddings only
for dedup bookkeeping (cosine > 0.9), never confidence.

## Run it

```sh
# 1. (optional) generate the synthetic natural image-request set (needs ANTHROPIC_API_KEY)
pnpm router-eval:gen-synthetic

# 2. place raw datasets under scripts/router-eval/data/ and describe them in
#    data/datasets.json (gitignored). Each entry: { source, path, limit? }.
pnpm router-eval:ingest            # -> data/manifest.json + leakage report

# 3. authoritative routing pass (reuses a running `pnpm dev`, or starts one)
pnpm router-eval:run               # -> data/routed.json

# 4. distributions
pnpm router-eval:report            # -> results/summary.{md,json}, console tables
```

`data/datasets.json` example:

```json
{
  "first-cut": [
    { "source": "gsm8k", "path": "scripts/router-eval/data/raw/gsm8k.json", "limit": 100 },
    { "source": "mbpp", "path": "scripts/router-eval/data/raw/mbpp.json", "limit": 100 },
    { "source": "magicbrush", "path": "scripts/router-eval/data/raw/magicbrush.json", "limit": 100 },
    { "source": "synthetic", "path": "scripts/router-eval/data/synthetic/image-new-natural.json" }
  ]
}
```

Raw rows load from JSONL, a JSON array, or the HuggingFace datasets-server
`{ rows: [{ row }] }` shape. Adapters take **only** user-authored text.

### Getting the data

Nothing under `data/` is committed, so a fresh clone has no datasets. Each
source is public on Hugging Face; export the split you want as JSONL into
`data/raw/` and name it in `data/datasets.json`. The adapter for each source
(`adapters/<source>.ts`) says which field it reads.

| source | Hugging Face dataset | needs |
|---|---|---|
| gsm8k | `openai/gsm8k` | nothing |
| mbpp | `google-research-datasets/mbpp` | nothing |
| magicbrush | `osunlp/MagicBrush` | nothing |
| aurora | `McGill-NLP/AURORA` | nothing |
| diffusiondb | `poloclub/diffusiondb` | nothing |
| lexica | `vera365/lexica_dataset` | nothing; eval only, never into exemplars |
| wildchat | `allenai/WildChat-1M` | `pnpm router-eval:download-wildchat`, then `router-eval:label-wildchat` with `ANTHROPIC_API_KEY` |
| synthetic | none, generated | `pnpm router-eval:gen-synthetic` with `ANTHROPIC_API_KEY` |

A first run needs none of the keyed sources: gsm8k, mbpp and magicbrush cover
three routes. `router-eval:run` drives a headless Chromium, so it needs one installed
(`pnpm exec playwright install chromium`).

## Datasets

| source | route | style | notes |
|---|---|---|---|
| gsm8k | text-reasoning | — | MIT; `question` only |
| mbpp | text-code | — | CC-BY-4.0; `text` only |
| magicbrush | image-generation-edit | natural | CC-BY-4.0; `instruction`; sets `hasAttachedImage` |
| synthetic | image-generation-new | natural | LLM-generated; the natural-language band |
| wildchat | text-general (+intent) | — | 2nd pass; LLM-labelled (`label-wildchat.ts`) |
| diffusiondb | image-generation-new | engineered | 2nd pass; engineered SD prompts |
| aurora | image-generation-edit | natural | 2nd pass; edit scale |
| lexica | image-generation-new | natural | eval-only cross-check |

## Licence discipline

- Raw datasets, synthetic/labelled outputs, per-record results, and
  cross-cluster error dumps are gitignored (`data/`). **Only** the harness code
  and aggregate `results/` (stats/histograms, no raw prompts) are committed.
- Take user prompts only; never ingest model outputs. CC-BY-NC / research-only sources (e.g. Lexica) are eval-only and
  must never be promoted into `src/router/exemplars/*`.
- The leakage guard asserts the eval set is disjoint from the exemplar corpus +
  `curated.json` (exact + cosine > 0.9) and fails loudly on overlap.

## Outputs

`results/summary.md` + `results/summary.json`: per-route accuracy, confusion
matrix, per-predicted-route confidence histograms (correct vs incorrect), the
image-generation-new band split (natural vs engineered correct vs wrong
text→image cross-cluster) with a per-route-floor sweep, and the path breakdown
(heuristic / embedding / fallback) for the speech-act-first hypothesis. The
raw cross-cluster error subset is dumped to the gitignored `data/`.
