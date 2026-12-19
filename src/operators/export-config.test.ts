import { describe, it, expect } from 'vitest'
import {
  buildNodeConfigModel,
  serializeNodeConfig,
  type CalculatorScenario,
} from './export-config.ts'

const own: CalculatorScenario = {
  modelId: 'qwen3-8b',
  inputUsdPer1m: 0.5,
  outputUsdPer1m: 2,
  cacheReadUsdPer1m: 0.1,
  tokensPerSec: 40,
  utilizationPct: 10,
  inputTokensPerOutput: 3,
  cachedSharePct: 70,
  costMode: 'own',
  otherMonthlyUsd: 10,
  hardwareUsd: 1800,
  hardwareYears: 3,
  powerWatts: 350,
  electricityUsdPerKwh: 0.15,
  rentalUsdPerHour: 0.35,
  passthroughInputUsdPer1m: 0.2,
  passthroughOutputUsdPer1m: 0.9,
  passthroughCachedInputUsdPer1m: 0.03,
}

describe('buildNodeConfigModel', () => {
  it('builds the wire-shaped model entry from the scenario', () => {
    expect(buildNodeConfigModel(own)).toEqual({
      id: 'qwen3-8b',
      input_rate_usd_per_1m: 0.5,
      output_rate_usd_per_1m: 2,
      cache_read_rate_usd_per_1m: 0.1,
    })
  })

  it('omits the cache-read field when no discount is advertised (null, not 0)', () => {
    const model = buildNodeConfigModel({ ...own, cacheReadUsdPer1m: null })
    expect('cache_read_rate_usd_per_1m' in model).toBe(false)
  })

  it('keeps a 0 cache-read rate (free cached reads is a real discount)', () => {
    const model = buildNodeConfigModel({ ...own, cacheReadUsdPer1m: 0 })
    expect(model.cache_read_rate_usd_per_1m).toBe(0)
  })

  it('placeholders a hand-entered model id so the entry stays valid-shaped', () => {
    const model = buildNodeConfigModel({ ...own, modelId: null })
    expect(model.id).toBe('your-model-id')
  })
})

describe('serializeNodeConfig', () => {
  it('emits a single-model YAML models list', () => {
    const yaml = serializeNodeConfig(own)
    expect(yaml).toBe(
      [
        'models:',
        '  - id: qwen3-8b',
        '    input_rate_usd_per_1m: 0.5',
        '    output_rate_usd_per_1m: 2',
        '    cache_read_rate_usd_per_1m: 0.1',
        '',
      ].join('\n'),
    )
  })

  it('omits the cache-read line when no discount is advertised', () => {
    const yaml = serializeNodeConfig({ ...own, cacheReadUsdPer1m: null })
    expect(yaml).not.toContain('cache_read_rate_usd_per_1m')
  })

  it('quotes a numeric-looking model id', () => {
    const yaml = serializeNodeConfig({ ...own, modelId: '123-model' })
    expect(yaml).toContain('id: "123-model"')
  })
})
