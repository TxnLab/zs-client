# Router eval — second-pass

- Runtime: **ort-web-wasm** (backend=wasm, model=Xenova/all-MiniLM-L6-v2) — authoritative for floor placement
- Records: **3460**
- Note: ORT-Web WASM (Playwright headless Chromium), backend asserted from session.config.device; authoritative for floor placement.

## Per-route accuracy

Overall: **76.3%** (2640/3460)

| expected route        | correct | total | accuracy |
| --------------------- | ------: | ----: | -------: |
| text-general          |    2342 |  2367 |    98.9% |
| text-code             |      85 |   493 |    17.2% |
| text-reasoning        |      40 |   303 |    13.2% |
| image-generation-new  |     122 |   197 |    61.9% |
| image-generation-edit |      51 |   100 |    51.0% |

## Confusion matrix (rows = expected, cols = predicted)

| expected ↓ \ predicted → | text-general | text-code | text-reasoning | image-generation-new | image-generation-edit |
| ------------------------ | -----------: | --------: | -------------: | -------------------: | --------------------: |
| text-general             |         2342 |        21 |              4 |                    0 |                     0 |
| text-code                |          403 |        85 |              5 |                    0 |                     0 |
| text-reasoning           |          261 |         2 |             40 |                    0 |                     0 |
| image-generation-new     |           75 |         0 |              0 |                  122 |                     0 |
| image-generation-edit    |           25 |        23 |              1 |                    0 |                    51 |

## Path breakdown per predicted route (heuristic / embedding / fallback)

Tests the speech-act-first hypothesis: are correct image commits mostly heuristic while embedding-path image commits are mostly wrong?

| predicted route       | path      | total | correct | incorrect |
| --------------------- | --------- | ----: | ------: | --------: |
| text-general          | embedding |   402 |     361 |        41 |
| text-general          | fallback  |  2704 |    1981 |       723 |
| text-code             | heuristic |    67 |      37 |        30 |
| text-code             | embedding |    64 |      48 |        16 |
| text-reasoning        | embedding |    50 |      40 |        10 |
| image-generation-new  | heuristic |   122 |     122 |         0 |
| image-generation-edit | heuristic |    51 |      51 |         0 |

## Per-predicted-route confidence histograms (buckets of 0.05, 0.00→1.00)

### text-general (3106 commits)

```
            0.0                            1.0
correct      ▂▆█▇▅▂▂▁           n=2342 min=0.113 p10=0.207 p25=0.251 median=0.306 p75=0.370 p90=0.432 max=0.813 mean=0.316
incorrect   ▁▄▇██▆▁             n=764 min=0.123 p10=0.192 p25=0.233 median=0.286 p75=0.341 p90=0.384 max=0.560 mean=0.289
```

### text-code (131 commits)

```
            0.0                            1.0
correct           ▆▃▁       █   n=85 min=0.401 p10=0.410 p25=0.425 median=0.510 p75=0.950 p90=0.950 max=0.950 mean=0.671
incorrect         ▂▂        █   n=46 min=0.404 p10=0.414 p25=0.466 median=0.950 p75=0.950 p90=0.950 max=0.950 mean=0.774
```

### text-reasoning (50 commits)

```
            0.0                            1.0
correct           █▃▂           n=40 min=0.402 p10=0.403 p25=0.418 median=0.433 p75=0.472 p90=0.508 max=0.651 mean=0.457
incorrect         █▃▅           n=10 min=0.405 p10=0.405 p25=0.412 median=0.435 p75=0.477 p90=0.509 max=0.520 mean=0.455
```

### image-generation-new (122 commits)

```
            0.0                            1.0
correct                     █   n=122 min=0.950 p10=0.950 p25=0.950 median=0.950 p75=0.950 p90=0.950 max=0.950 mean=0.950
incorrect                       n=0
```

### image-generation-edit (51 commits)

```
            0.0                            1.0
correct                     █   n=51 min=0.950 p10=0.950 p25=0.950 median=0.950 p75=0.950 p90=0.950 max=0.950 mean=0.950
incorrect                       n=0
```

## image-generation-new commit bands — do they separate?

| band                             | stats                                                                                     |
| -------------------------------- | ----------------------------------------------------------------------------------------- |
| correct image-new (natural)      | n=110 min=0.950 p10=0.950 p25=0.950 median=0.950 p75=0.950 p90=0.950 max=0.950 mean=0.950 |
| correct image-new (engineered)   | n=0                                                                                       |
| wrong text→image (cross-cluster) | n=0                                                                                       |

```
            0.0                            1.0
nat-correct                   █
eng-correct
t2i-wrong
```

### Per-route image-floor sweep

For each candidate floor, wrong cross-cluster image commits caught vs correct image-new commits flipped to fallback.

| floor | wrong caught | wrong total | correct lost (nat) | correct lost (eng) |
| ----: | -----------: | ----------: | -----------------: | -----------------: |
|  0.40 |            0 |           0 |                  0 |                  0 |
|  0.42 |            0 |           0 |                  0 |                  0 |
|  0.44 |            0 |           0 |                  0 |                  0 |
|  0.46 |            0 |           0 |                  0 |                  0 |
|  0.48 |            0 |           0 |                  0 |                  0 |
|  0.50 |            0 |           0 |                  0 |                  0 |
|  0.52 |            0 |           0 |                  0 |                  0 |
|  0.54 |            0 |           0 |                  0 |                  0 |
|  0.56 |            0 |           0 |                  0 |                  0 |
|  0.58 |            0 |           0 |                  0 |                  0 |
|  0.60 |            0 |           0 |                  0 |                  0 |

## WASM↔WebGPU cross-backend confidence delta

Per-prompt confidence delta (WASM − WebGPU) over 3460 prompts routed on both backends (WASM = `wasm`, WebGPU = `webgpu`).

| metric                           | stats                                                                                           |
| -------------------------------- | ----------------------------------------------------------------------------------------------- |
| signed delta (wasm − webgpu)     | n=3460 min=-0.662 p10=-0.024 p25=-0.013 median=-0.003 p75=0.003 p90=0.010 max=0.612 mean=-0.010 |
| absolute delta \|wasm − webgpu\| | n=3460 min=0.000 p10=0.001 p25=0.003 median=0.008 p75=0.015 p90=0.026 max=0.662 mean=0.019      |

Route disagreements (different committed route across backends): **151/3460**.

## Cross-cluster errors

124 cross-cluster mis-routes (text↔image) dumped to `scripts/router-eval/data/cross-cluster-errors.json` (gitignored, raw prompts).
