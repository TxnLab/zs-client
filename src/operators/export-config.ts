// Operator earnings-calculator node config — the model-pricing block a node
// operator pastes straight into their node's config. Mirrors the
// `/v1/zs/details` `models[]` wire entry field for field (snake_case, per
// `proto/go/inject/details.go`): only the rates the calculator drives, none
// of the calculator's own private what-if assumptions (utilization, hardware
// sheet, cache-hit share) — the node doesn't read those, so they don't belong
// in a config block the operator is meant to copy verbatim.

export type CostMode = 'own' | 'rental' | 'passthrough'

/** The raw calculator scenario — parsed numbers, not the raw string state.
 *  `cacheReadUsdPer1m` is null when the operator advertises no cache discount
 *  (distinct from 0 = free), matching the wire's absent-vs-0 semantics. */
export interface CalculatorScenario {
  /** Model id when one was picked from the market, else null (hand-entered
   *  rates — the config still exports, with a placeholder id). */
  modelId: string | null
  inputUsdPer1m: number
  outputUsdPer1m: number
  cacheReadUsdPer1m: number | null
  tokensPerSec: number
  utilizationPct: number
  inputTokensPerOutput: number
  cachedSharePct: number
  costMode: CostMode
  otherMonthlyUsd: number
  // own
  hardwareUsd: number
  hardwareYears: number
  powerWatts: number
  electricityUsdPerKwh: number
  // rental
  rentalUsdPerHour: number
  // passthrough
  passthroughInputUsdPer1m: number
  passthroughOutputUsdPer1m: number
  passthroughCachedInputUsdPer1m: number | null
}

// Placeholder id for a hand-entered scenario, so the config is still a
// valid-shaped model entry the operator just renames.
const CUSTOM_MODEL_ID = 'your-model-id'

type ConfigScalar = string | number

/** The node-config model entry — snake_case wire names, only the fields the
 *  calculator drives. Omits `cache_read_rate_usd_per_1m` entirely when no
 *  discount is advertised (mirrors the node omitting the field). */
export interface NodeConfigModel {
  id: string
  input_rate_usd_per_1m: number
  output_rate_usd_per_1m: number
  cache_read_rate_usd_per_1m?: number
}

export function buildNodeConfigModel(scenario: CalculatorScenario): NodeConfigModel {
  const model: NodeConfigModel = {
    id: scenario.modelId ?? CUSTOM_MODEL_ID,
    input_rate_usd_per_1m: scenario.inputUsdPer1m,
    output_rate_usd_per_1m: scenario.outputUsdPer1m,
  }
  if (scenario.cacheReadUsdPer1m !== null) {
    model.cache_read_rate_usd_per_1m = scenario.cacheReadUsdPer1m
  }
  return model
}

function yamlScalar(v: ConfigScalar): string {
  if (typeof v === 'number') return String(v)
  // Quote only when the string would otherwise be ambiguous (empty, or a token
  // YAML would coerce to a non-string). Plain ids stay unquoted.
  if (v === '' || /^[\d-]|[:#]|^(true|false|null|yes|no)$/i.test(v)) {
    return `"${v.replace(/"/g, '\\"')}"`
  }
  return v
}

/** Render the node-config model entry as a single-model `models:` YAML list —
 *  the exact shape a node's pricing config expects, ready to paste in. */
export function serializeNodeConfig(scenario: CalculatorScenario): string {
  const model = buildNodeConfigModel(scenario)
  const lines = ['models:']
  Object.entries(model).forEach(([k, v], i) => {
    const prefix = i === 0 ? '  - ' : '    '
    lines.push(`${prefix}${k}: ${yamlScalar(v as ConfigScalar)}`)
  })
  return `${lines.join('\n')}\n`
}
