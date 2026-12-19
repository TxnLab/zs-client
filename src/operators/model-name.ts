// Heuristic parser for HF-style model ids → coordinates (family / size /
// quant / variant), used ONLY for client-side grouping, display, and search
// when an operator advertises no declared `coordinates` (model_identity.md
// Layer 4). It is a best-effort fallback: real-world ids are wildly
// inconsistent, so this WILL be wrong sometimes. It never feeds routing,
// billing, the signed id, or selection — declared coordinates and (for
// equivalence) the weights digest are the trustworthy signals. Declared
// coordinates always win; this only fills gaps (see effectiveCoordinates in
// operator-details.ts).

export interface ParsedCoordinates {
  org?: string // the HF org prefix, original case ("Qwen", "google")
  base?: string // version+size core, lowercased, org/quant/variant/format stripped
  family?: string // grouping key, `${org}/${base}` lowercased
  parameters?: number // total params, e.g. 26e9 from "26b"
  activeParameters?: number // MoE active params, e.g. 4e9 from the "a4b" token
  quantization?: string // "Q4_K_M", "fp8", ... when embedded in the id
  variant?: string // "uncensored", "instruct", ...
}

// Weight-format tokens. `q\d…` matches Q4_K_M / Q8_0 etc. without matching
// "qwen" (needs a digit right after q). IQ* covers the i-quants.
const QUANT_RE = /\b(iq\d[a-z0-9_]*|q\d+(?:_[a-z0-9]+)*|awq|gptq|fp8|fp16|bf16|int4|int8|\d+bit)\b/i
// Lineage/finetune labels, ordered MOST-SPECIFIC first so a multi-token id
// ("…-Instruct-uncensored") yields the distinguishing label, not the generic
// one. "it" is Google's instruct suffix (gemma-2-9b-it).
const VARIANT_PRIORITY = [
  'uncensored',
  'abliterated',
  'instruct',
  'chat',
  'dpo',
  'sft',
  'it',
  'base',
]
// Container / packaging / framework suffixes that are NOT quant levels and must
// be stripped from the base so e.g. "...-GGUF" clusters with the clean id.
const FORMAT_RE = /\b(gguf|hf|mlx|onnx|safetensors)\b/gi
// MoE active-params token, e.g. "a4b" / "a3b".
const ACTIVE_RE = /\ba(\d+(?:\.\d+)?)b\b/i
const SIZE_B_RE = /\b(\d+(?:\.\d+)?)b\b/i
const SIZE_M_RE = /\b(\d+(?:\.\d+)?)m\b/i
// Context-length suffixes (128k, 262k, 1m, 32k) — strip from the base so
// "...-instruct-128k" and "...-instruct-256k" share a family.
const CTX_K_RE = /\b\d+k\b/gi
const CTX_M_RE = /\b\d+(?:\.\d+)?m\b/gi
// Smallest \d+m we'll read as a *param* count (M-param LLMs are ≥ ~50M); below
// this an "Nm" token is almost always a context length (1m/2m), not params.
const MIN_M_PARAMS = 50_000_000

function tokenRe(tok: string, flags = 'i'): RegExp {
  return new RegExp(`\\b${tok}\\b`, flags)
}

function sizeToNumber(num: string, unit: 'b' | 'm'): number {
  const n = parseFloat(num)
  if (!Number.isFinite(n) || n <= 0) return 0
  return Math.round(n * (unit === 'b' ? 1e9 : 1e6))
}

// GGUF q-level / i-quant tokens are conventionally uppercased (Q4_K_M, IQ3_M);
// the rest (fp8, bf16, awq, gptq, int4, 4bit) are lowercase — matching HF /
// SPEC §3c casing so a parsed chip reads consistently with a declared one.
function normalizeQuant(raw: string): string {
  const low = raw.toLowerCase()
  return /^(q\d|iq\d)/.test(low) ? raw.toUpperCase() : low
}

export function parseModelName(id: string): ParsedCoordinates {
  const out: ParsedCoordinates = {}
  if (!id || typeof id !== 'string') return out

  const s = id.trim().replace(/\.(gguf|safetensors|bin|pt|pth)$/i, '')

  let org: string | undefined
  let name = s
  const slash = s.indexOf('/')
  if (slash > 0) {
    org = s.slice(0, slash)
    name = s.slice(slash + 1)
  }
  const lower = name.toLowerCase()

  const q = lower.match(QUANT_RE)
  if (q) out.quantization = normalizeQuant(q[1])

  // Most-specific variant token present.
  for (const t of VARIANT_PRIORITY) {
    if (tokenRe(t).test(lower)) {
      out.variant = t
      break
    }
  }

  // Active params first, so its "a4b" isn't also read as the total "4b".
  const a = lower.match(ACTIVE_RE)
  if (a) {
    const active = sizeToNumber(a[1], 'b')
    if (active > 0) out.activeParameters = active
  }
  // Total size: search with the active token removed. Prefer a "b" size; only
  // accept an "m" size above MIN_M_PARAMS (else it's a context length).
  const withoutActive = lower.replace(ACTIVE_RE, ' ')
  const szB = withoutActive.match(SIZE_B_RE)
  if (szB) {
    const p = sizeToNumber(szB[1], 'b')
    if (p > 0) out.parameters = p
  } else {
    const szM = withoutActive.match(SIZE_M_RE)
    if (szM) {
      const p = sizeToNumber(szM[1], 'm')
      if (p >= MIN_M_PARAMS) out.parameters = p
    }
  }

  // base = the id with org / quant / ALL variant tokens / active / format /
  // context-length stripped (the size token is KEPT — "gemma-4-26b"). Collapse
  // the gaps the strips leave without mangling version dots ("qwen2.5-7b").
  let base = lower
  if (out.quantization) base = base.replace(new RegExp(QUANT_RE.source, 'gi'), '')
  for (const t of VARIANT_PRIORITY) base = base.replace(tokenRe(t, 'gi'), '')
  base = base.replace(ACTIVE_RE, '').replace(FORMAT_RE, '').replace(CTX_K_RE, '')
  // Strip an "Nm" context suffix only when we already found a real "b" param
  // size (so we don't drop a genuine M-param model's size token).
  if (out.parameters !== undefined && szB) base = base.replace(CTX_M_RE, '')
  base = base
    .replace(/[\s_]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
  if (base) out.base = base
  if (org) out.org = org

  const famBase = out.base ?? lower
  if (famBase) out.family = org ? `${org.toLowerCase()}/${famBase}` : famBase

  return out
}
