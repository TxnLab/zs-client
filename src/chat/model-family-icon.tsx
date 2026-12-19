import type { ComponentType, CSSProperties } from 'react'
import { Zap } from 'lucide-react'

// @lobehub/icons ships no `exports` map, and both its barrel and the
// per-icon `index.js` pull uninstalled peer deps (`@lobehub/ui`,
// `antd`) via the Avatar/feature components — importing either breaks
// Vite dev prebundling. The Mono components are dependency-free
// (react + a constants module), so each family mark is deep-imported
// from `components/Mono` directly. Keep every @lobehub/icons import
// confined to this module.
import AnthropicMono from '@lobehub/icons/es/Anthropic/components/Mono'
import DeepSeekMono from '@lobehub/icons/es/DeepSeek/components/Mono'
import FireworksMono from '@lobehub/icons/es/Fireworks/components/Mono'
import FluxMono from '@lobehub/icons/es/Flux/components/Mono'
import GeminiMono from '@lobehub/icons/es/Gemini/components/Mono'
import InceptionMono from '@lobehub/icons/es/Inception/components/Mono'
import MetaMono from '@lobehub/icons/es/Meta/components/Mono'
import MinimaxMono from '@lobehub/icons/es/Minimax/components/Mono'
import MistralMono from '@lobehub/icons/es/Mistral/components/Mono'
import MoonshotMono from '@lobehub/icons/es/Moonshot/components/Mono'
import OpenAIMono from '@lobehub/icons/es/OpenAI/components/Mono'
import QwenMono from '@lobehub/icons/es/Qwen/components/Mono'
import StepfunMono from '@lobehub/icons/es/Stepfun/components/Mono'
import TencentMono from '@lobehub/icons/es/Tencent/components/Mono'
import XAIMono from '@lobehub/icons/es/XAI/components/Mono'
import ZaiMono from '@lobehub/icons/es/ZAI/components/Mono'

import { cn } from '@/lib/utils'

/**
 * Family-icon resolution for the model picker and composer pill.
 * Families resolve by regex over the RAW
 * model id — ids are canonical on a decentralized catalog; display
 * names don't exist on the wire, so they are never keyed on. Unknown
 * ids get a *designed* fallback (dashed rounded square + center dot)
 * so an unmatched family reads as intentional, not broken.
 */

export type ModelFamily =
  | 'anthropic'
  | 'openai'
  | 'google'
  | 'deepseek'
  | 'zai'
  | 'zimage'
  | 'qwen'
  | 'flux'
  | 'meta'
  | 'xai'
  | 'mistral'
  | 'moonshot'
  | 'minimax'
  | 'xiaomi'
  | 'stepfun'
  | 'tencent'
  | 'inception'
  | 'fireworks'
  | 'poolside'
  | 'amazon'
  | 'thinkingmachines'
  | 'reflection'

// Priority-ordered: first match wins (e.g. "deepseek-r1-distill-qwen"
// stays deepseek even though "qwen" also appears).
const FAMILY_RULES: ReadonlyArray<readonly [RegExp, ModelFamily]> = [
  [/claude/i, 'anthropic'],
  [/\bgpt|o\d/i, 'openai'],
  [/gemma|gemini/i, 'google'],
  [/deepseek/i, 'deepseek'],
  [/\bglm/i, 'zai'],
  [/z-?image/i, 'zimage'],
  [/qwen/i, 'qwen'],
  [/flux/i, 'flux'],
  // Meta's Muse line (muse-spark-*, muse-ember). Must precede the
  // Fireworks rule, whose \bember\b would otherwise claim muse-ember.
  [/llama|\bmuse\b/i, 'meta'],
  [/grok|x-ai/i, 'xai'],
  [/mistral|mixtral|ministral|magistral|codestral|pixtral|devstral/i, 'mistral'],
  // Moonshot AI ships models under the Kimi product name (e.g.
  // moonshotai/kimi-k3), so match both the org and the product.
  [/moonshot|kimi/i, 'moonshot'],
  [/minimax/i, 'minimax'],
  // Xiaomi's org is `XiaomiMiMo`; the model line is `MiMo` — match both.
  [/xiaomi|mimo/i, 'xiaomi'],
  [/stepfun|step-\d/i, 'stepfun'],
  // Tencent's LLMs are Hunyuan-branded (e.g. `tencent/Hy3`, Hy = Hunyuan);
  // \b before hy avoids fusing into unrelated ids.
  [/tencent|hunyuan|\bhy\d/i, 'tencent'],
  // Inception ships the Mercury diffusion-LLM line (e.g. mercury-2.5).
  [/inception|mercury/i, 'inception'],
  // Fireworks' in-house Ember line (e.g. ember-1). Word-bounded so
  // "member"/"remember"/"december" can't fuse into it.
  [/fireworks|\bember\b/i, 'fireworks'],
  // Poolside ships the Laguna model line (e.g. poolside/Laguna-S-2.1-NVFP4);
  // match both the org and the product.
  [/poolside|laguna/i, 'poolside'],
  // Amazon's Ergo line (e.g. amazon/ergo-1.0); word-bounded so "ergo"
  // inside another word can't fuse into it.
  [/amazon|\bergo\b/i, 'amazon'],
  // Thinking Machines' Inkling line (e.g. Inkling-2-Mini).
  [/thinking-?machines|\binkling\b/i, 'thinkingmachines'],
  // Reflection AI's Beam line (e.g. beam-1.0-501b-a23b). Bare
  // "reflection" is not keyed on: community fine-tunes use it as a
  // suffix (reflection-llama-*), and those are not Reflection AI's.
  [/reflection-?ai|\bbeam\b/i, 'reflection'],
]

export function familyForModelId(modelId: string): ModelFamily | 'unknown' {
  for (const [re, family] of FAMILY_RULES) {
    if (re.test(modelId)) return family
  }
  return 'unknown'
}

/** Human-readable brand labels for the family filter — the presentation
 *  half of `familyForModelId`'s classification. `'unknown'` reads as
 *  "Other" (the designed catch-all), matching the dashed fallback glyph. */
export const FAMILY_LABELS: Record<ModelFamily | 'unknown', string> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  google: 'Google',
  deepseek: 'DeepSeek',
  zai: 'Z.ai',
  zimage: 'Z-Image',
  qwen: 'Qwen',
  flux: 'FLUX',
  meta: 'Meta',
  xai: 'xAI',
  mistral: 'Mistral',
  moonshot: 'Moonshot AI',
  minimax: 'MiniMax',
  xiaomi: 'Xiaomi',
  stepfun: 'StepFun',
  tencent: 'Tencent',
  inception: 'Inception',
  fireworks: 'Fireworks',
  poolside: 'Poolside',
  amazon: 'Amazon',
  thinkingmachines: 'Thinking Machines',
  reflection: 'Reflection AI',
  unknown: 'Other',
}

interface MonoIconProps {
  size?: number | string
  style?: CSSProperties
  className?: string
  'aria-hidden'?: boolean
}

/** z-image — not in @lobehub/icons, so the mark is inlined locally
 *  (glyph extracted from https://z-image.net/logo.svg; the gradient
 *  app-icon background is dropped since our tiles provide the
 *  container). Conforms to the same Mono interface as the library
 *  components, so the glyph map composes both sources transparently —
 *  the pattern for any future family the library lacks. */
function ZImageMono({ size = '1em', style, className, ...rest }: MonoIconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      style={{ flex: 'none', lineHeight: 1, ...style }}
      className={className}
      xmlns="http://www.w3.org/2000/svg"
      {...rest}
    >
      <path
        fill="currentColor"
        fillRule="evenodd"
        clipRule="evenodd"
        d="M4 .997a.5.5 0 0 0-1 0V1c0 .005 0 .015-.002.029a1.344 1.344 0 0 1-.133.498.817.817 0 0 1-.275.323C2.47 1.93 2.288 2 2 2a.5.5 0 0 0 0 1c.288 0 .47.07.59.15a.818.818 0 0 1 .275.324A1.344 1.344 0 0 1 3 4v.003a.5.5 0 0 0 1 0V4c0-.005 0-.015.002-.029a1.344 1.344 0 0 1 .133-.498.818.818 0 0 1 .275-.323C4.53 3.07 4.712 3 5 3a.5.5 0 0 0 0-1c-.288 0-.47-.07-.59-.15a.818.818 0 0 1-.275-.324A1.344 1.344 0 0 1 4 1V.997Zm4.6 3.6v.022l.005.084a3.58 3.58 0 0 0 .357 1.328c.177.354.433.69.805.939.37.245.888.43 1.633.43a.6.6 0 1 1 0 1.2c-.745 0-1.264.185-1.633.43a2.385 2.385 0 0 0-.805.938 3.579 3.579 0 0 0-.361 1.414L8.6 11.4a.6.6 0 0 1-1.2.002V11.382a3.57 3.57 0 0 0-.044-.414 3.579 3.579 0 0 0-.318-1 2.385 2.385 0 0 0-.805-.938c-.37-.245-.888-.43-1.633-.43a.6.6 0 0 1 0-1.2c.745 0 1.264-.185 1.633-.43.373-.249.628-.584.805-.938A3.58 3.58 0 0 0 7.4 4.618L7.4 4.6v-.002a.6.6 0 0 1 1.2 0ZM8 1a.75.75 0 0 0 0 1.5h3.125A2.375 2.375 0 0 1 13.5 4.875v6.25a2.375 2.375 0 0 1-2.375 2.375h-6.25A2.375 2.375 0 0 1 2.5 11.125V6.698a.75.75 0 1 0-1.5 0v4.427A3.875 3.875 0 0 0 4.875 15h6.25A3.875 3.875 0 0 0 15 11.125v-6.25A3.875 3.875 0 0 0 11.125 1H8Z"
      />
    </svg>
  )
}

/** Xiaomi — @lobehub/icons only ships the `XiaomiMiMo` wordmark, which
 *  turns to mush at tile scale. The iconic "MI" squircle logomark reads
 *  far better small (path from simple-icons' `xiaomi` glyph, 24×24).
 *  Same inlining pattern as ZImageMono. */
function XiaomiMono({ size = '1em', style, className, ...rest }: MonoIconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      style={{ flex: 'none', lineHeight: 1, ...style }}
      className={className}
      xmlns="http://www.w3.org/2000/svg"
      {...rest}
    >
      <path
        fill="currentColor"
        fillRule="evenodd"
        clipRule="evenodd"
        d="M12 0C8.016 0 4.756.255 2.493 2.516.23 4.776 0 8.033 0 12.012c0 3.98.23 7.235 2.494 9.497C4.757 23.77 8.017 24 12 24c3.983 0 7.243-.23 9.506-2.491C23.77 19.247 24 15.99 24 12.012c0-3.984-.233-7.243-2.502-9.504C19.234.252 15.978 0 12 0zM4.906 7.405h5.624c1.47 0 3.007.068 3.764.827.746.746.827 2.233.83 3.676v4.54a.15.15 0 0 1-.152.147h-1.947a.15.15 0 0 1-.152-.148V11.83c-.002-.806-.048-1.634-.464-2.051-.358-.36-1.026-.441-1.72-.458H7.158a.15.15 0 0 0-.151.147v6.98a.15.15 0 0 1-.152.148H4.906a.15.15 0 0 1-.15-.148V7.554a.15.15 0 0 1 .15-.149zm12.131 0h1.949a.15.15 0 0 1 .15.15v8.892a.15.15 0 0 1-.15.148h-1.949a.15.15 0 0 1-.151-.148V7.554a.15.15 0 0 1 .151-.149zM8.92 10.948h2.046c.083 0 .15.066.15.147v5.352a.15.15 0 0 1-.15.148H8.92a.15.15 0 0 1-.152-.148v-5.352a.15.15 0 0 1 .152-.147Z"
      />
    </svg>
  )
}

/** Poolside — not in @lobehub/icons, so the logomark is inlined locally
 *  (spiral path from https://poolside.ai/favicon/favicon.svg; the alpha
 *  fade-mask + gradient defs are dropped, so the mark is a solid glyph that
 *  inherits the tile color via currentColor). Same inlining pattern as
 *  ZImageMono. */
function PoolsideMono({ size = '1em', style, className, ...rest }: MonoIconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 32 32"
      fill="none"
      style={{ flex: 'none', lineHeight: 1, ...style }}
      className={className}
      xmlns="http://www.w3.org/2000/svg"
      {...rest}
    >
      <path
        fill="currentColor"
        d="M3.41712 9.86302C6.80654 2.91367 15.1874 0.0275226 22.1368 3.41673C29.0863 6.80621 31.9726 15.188 28.5831 22.1374C25.1936 29.0867 16.8118 31.9722 9.86243 28.5827C4.66204 26.0461 1.73968 20.7158 2.01477 15.2849L2.05188 14.7595L2.07239 14.6081C2.21562 13.8614 2.90513 13.3305 3.67884 13.3992C4.45222 13.468 5.03641 14.1117 5.04602 14.8718L5.04016 15.0251L5.01087 15.4382C4.81888 19.2309 6.61285 22.9542 9.87512 25.1355L13.9933 16.6902L4.10755 11.8689C3.40938 11.5284 3.09379 10.7172 3.35657 10.0036L3.41712 9.86302ZM12.5714 26.4499C17.2445 27.9897 22.4003 26.2141 25.1349 22.1238L16.6896 18.0056L12.5714 26.4499ZM23.7208 8.16575C23.7497 8.57599 23.771 9.00755 23.7794 9.45579C23.8234 11.8115 23.5514 14.7561 22.5206 17.5115L26.4493 19.4275C27.7704 15.4172 26.6506 11.0524 23.7208 8.16575ZM20.5333 6.70384C19.8869 7.05321 19.0593 7.56983 18.1691 8.239C16.5266 9.47362 14.7653 11.1474 13.504 13.114L19.8097 16.1892C20.5828 13.9845 20.8187 11.5667 20.7804 9.51243C20.7596 8.39857 20.656 7.42837 20.5333 6.70384ZM17.4181 5.09153C13.3401 4.56091 9.21077 6.36601 6.86438 9.87571L10.7941 11.7917C12.3304 9.28322 14.4831 7.25617 16.3663 5.84056C16.7246 5.57129 17.0771 5.32128 17.4181 5.09153Z"
      />
    </svg>
  )
}

/** Reflection AI — added to @lobehub/icons in 6.x, but this app pins
 *  5.x, whose module layout the deep imports above depend on. The path is
 *  copied from 6.21.0's `Reflection/components/Mono` (MIT) rather than
 *  taking a major bump for one mark; switch to the deep import when the
 *  pin moves. The left ring is a hole by winding direction, not evenodd. */
function ReflectionMono({ size = '1em', style, className, ...rest }: MonoIconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      style={{ flex: 'none', lineHeight: 1, ...style }}
      className={className}
      xmlns="http://www.w3.org/2000/svg"
      {...rest}
    >
      <path d="M24 12a5.718 5.718 0 1 1-11.437 0A5.718 5.718 0 0 1 24 12M5.718 6.282a5.718 5.718 0 1 0 0 11.436 5.718 5.718 0 0 0 0-11.436M10.31 12a4.591 4.591 0 1 1-9.182 0 4.591 4.591 0 0 1 9.182 0" />
    </svg>
  )
}

/** Amazon — the smile-and-arrow mark, not the AWS logo that
 *  @lobehub/icons carries: the Ergo line is branded by Amazon, not AWS.
 *  The brand orange becomes currentColor so it takes the tile color. */
function AmazonMono({ size = '1em', style, className, ...rest }: MonoIconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="470 485 4060 4060"
      fill="currentColor"
      style={{ flex: 'none', lineHeight: 1, ...style }}
      className={className}
      xmlns="http://www.w3.org/2000/svg"
      {...rest}
    >
      <path d="M482.2,2086.3c-18.6,14.7-22.6,39.2-11.8,73.6,9.8,30.4,32.9,68.2,69.1,113.3,146.1,180.5,320.2,330.5,522.3,450.2,202.1,119.7,418.3,207.9,648.8,264.8,231.5,57.9,467.9,86.8,709.1,86.8s603.2-45.1,882.8-135.4c279.5-89.3,513-214.8,700.3-376.6,65.7-57.9,98.6-104,98.6-138.3s-5.4-25.5-16.2-38.3c-14.7-14.7-32.4-19.6-53-14.7-20.6,4.9-49.5,17.2-86.8,36.8-179.5,94.2-398.2,169.2-656.2,225.1-257,56.9-525.2,85.3-804.8,85.3s-680.7-47.1-1003.4-141.2c-322.7-94.2-608.6-241.3-857.7-441.4-36.3-28.4-65.7-46.6-88.3-54.4-21.6-7.8-39.2-6.4-53,4.4Z" />
      <path d="M3751.3,2159.9c-20.6,19.6-26,40.2-16.2,61.8,6.9,15.7,20.1,24.5,39.7,26.5,19.6,2.9,47.6,1,83.9-5.9,58.9-12.8,120.2-21.6,183.9-26.5,63.8-3.9,119.2-2.9,166.3,2.9,47.1,6.9,76.5,18.6,88.3,35.3,17.6,26.5,11.3,82.4-19.1,167.7-29.4,85.3-69.6,168.2-120.7,248.6-19.6,32.4-31.4,57.9-35.3,76.5-3.9,18.6,1,34.3,14.7,47.1,8.8,8.8,18.6,13.2,29.4,13.2,28.5,0,69.6-25,123.6-75,97.1-84.4,165.3-184.4,204.5-300.1,21.6-59.8,34.8-122.6,39.7-188.3,4.9-65.7-2.5-112.8-22.1-141.2-18.6-27.5-59.8-50-123.6-67.7-62.8-17.7-126-26.5-189.8-26.5-124.6,0-242.8,29.4-354.6,88.3-41.2,22.6-72.1,43.6-92.7,63.3Z" />
    </svg>
  )
}

/** Thinking Machines — not in @lobehub/icons. The company has no
 *  logomark, only this two-line THINKING / MACHINES wordmark, so it is
 *  used as-is; the wide viewBox letterboxes inside the square box
 *  (default preserveAspectRatio centers it). */
function ThinkingMachinesMono({ size = '1em', style, className, ...rest }: MonoIconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 91.7998 34"
      fill="currentColor"
      style={{ flex: 'none', lineHeight: 1, ...style }}
      className={className}
      xmlns="http://www.w3.org/2000/svg"
      {...rest}
    >
      <path d="M5.77637 30.1113H5.8125L9.61621 21.5127H11.6064V34H9.63379V25.6514H9.59863L6.46973 32.4121H5.11914L2.00879 25.6514H1.97266V34H0V21.5127H1.97266L5.77637 30.1113ZM24.8838 34H22.7861L21.7197 31.0391H17.0811L16.0146 34H13.917L18.4316 21.5127H20.3867L24.8838 34ZM36.5635 23.4922V25.1338H34.501V24.2236L33.5596 23.2959H29.8262L28.8135 24.2949V31.2168L29.8262 32.2158H33.5596L34.501 31.2881V30.3789H36.5635V32.0195L34.5898 34H28.7598L26.752 31.9844V23.5283L28.7598 21.5127H34.5898L36.5635 23.4922ZM41.3877 26.8818H47.04V21.5127H49.1025V34H47.04V28.666H41.3877V34H39.3262V21.5127H41.3877V26.8818ZM54.6377 34H52.5762V21.5127H54.6377V34ZM65.8467 30.5928H65.8828V21.5127H67.8555V34H65.9717L60.1055 24.9375H60.0703V34H58.0977V21.5127H59.9814L65.8467 30.5928ZM79.915 23.2783H73.3027V26.8467H79.3994V28.5947H73.3027V32.2334H79.915V34H71.2412V21.5127H79.915V23.2783ZM91.6582 23.3496V24.9375H89.6318V23.9746L88.9385 23.2959H85.2412L84.5479 23.9746V26.0439L85.2412 26.7217H89.9688L91.7998 28.5586V32.127L89.9336 34H84.3164L82.4863 32.1621V30.5928H84.5127V31.5381L85.1875 32.2158H89.0625L89.7734 31.5029V29.2012L89.0801 28.5059H84.3525L82.5215 26.6855V23.3496L84.3525 21.5127H89.8271L91.6582 23.3496ZM17.5781 29.3086H21.2402L19.4092 24.0273H19.374L17.5781 29.3086ZM12.7705 1.76562H9.03711V12.4873H6.97559V1.76562H3.24316V0H12.7705V1.76562ZM17.3232 5.36914H22.9756V0H25.0381V12.4873H22.9756V7.15332H17.3232V12.4873H15.2617V0H17.3232V5.36914ZM30.5732 12.4873H28.5117V0H30.5732V12.4873ZM41.7822 9.08008H41.8184V0H43.791V12.4873H41.9072L36.041 3.4248H36.0059V12.4873H34.0322V0H35.917L41.7822 9.08008ZM49.2383 5.36914H51.46L54.5352 0H56.8281L53.2197 6.22559L57.1299 12.4873H54.7832L51.46 7.15332H49.2383V12.4873H47.1758V0H49.2383V5.36914ZM61.585 12.4873H59.5234V0H61.585V12.4873ZM72.7939 9.08008H72.8301V0H74.8027V12.4873H72.9189L67.0527 3.4248H67.0176V12.4873H65.0449V0H66.9287L72.7939 9.08008ZM87.9287 1.98047V3.62109H85.8662V2.71191L84.9248 1.78418H81.085L80.0723 2.7832V9.70508L81.085 10.7041H84.9248L85.9199 9.72266V7.45703H83.2002V5.67285H87.9287V10.4717L85.9199 12.4873H80.0186L78.0107 10.4717V2.01562L80.0186 0H85.9551L87.9287 1.98047Z" />
    </svg>
  )
}

const FAMILY_GLYPHS: Record<ModelFamily, ComponentType<MonoIconProps>> = {
  anthropic: AnthropicMono,
  openai: OpenAIMono,
  google: GeminiMono,
  deepseek: DeepSeekMono,
  // GLM models ship under the Z.ai brand (Zhipu's 2025 rebrand) — the
  // package still also carries the legacy `Zhipu` constellation mark;
  // deliberately not used.
  zai: ZaiMono,
  zimage: ZImageMono,
  qwen: QwenMono,
  flux: FluxMono,
  meta: MetaMono,
  // xAI's company mark; the family is branded by the org, not the Grok
  // product, matching how the picker labels it.
  xai: XAIMono,
  mistral: MistralMono,
  // Moonshot AI's company mark; the Kimi product glyph is also in the
  // library but the org logo matches how the family is branded here.
  moonshot: MoonshotMono,
  minimax: MinimaxMono,
  // Xiaomi's MiMo family; the library's only mark for it is `XiaomiMiMo`.
  xiaomi: XiaomiMono,
  stepfun: StepfunMono,
  // Tencent's company mark (its LLMs are Hunyuan-branded).
  tencent: TencentMono,
  // Inception's company mark (the Mercury model line).
  inception: InceptionMono,
  // Fireworks' company mark (the Ember model line).
  fireworks: FireworksMono,
  // Poolside's company logomark (the Laguna model line).
  poolside: PoolsideMono,
  amazon: AmazonMono,
  thinkingmachines: ThinkingMachinesMono,
  // Reflection AI's company mark (the Beam model line).
  reflection: ReflectionMono,
}

/** Dashed rounded square — the explicit "family unknown" state.
 *  A deliberate fallback, not a missing icon. */
function UnknownGlyph({ size }: { size: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {/* pathLength normalizes the perimeter to 48 so the 3-on/3-off
          dash pattern divides it exactly (8 periods) — without it the
          ~53.1px real perimeter leaves a remainder that wraps at the
          path start and fuses two dashes in the top-left corner. */}
      <rect x="4.5" y="4.5" width="15" height="15" rx="4" pathLength={48} strokeDasharray="3 3" />
    </svg>
  )
}

export type FamilyTileSize = 'row' | 'pill' | 'detail'

// Tile box / glyph sizes per surface: 28px
// rows, 20px composer pill, 36px detail header.
const TILE_PX: Record<FamilyTileSize, { box: number; glyph: number }> = {
  row: { box: 28, glyph: 17 },
  pill: { box: 20, glyph: 13 },
  detail: { box: 36, glyph: 20 },
}

const TILE_BOX_CLASS: Record<FamilyTileSize, string> = {
  row: 'size-7 rounded-lg',
  pill: 'size-5 rounded-md',
  detail: 'size-9 rounded-lg',
}

/** Bare family mark, no tile — for surfaces that are already a
 *  container themselves (the composer's model pill). A second rounded
 *  box nested inside a pill reads as doubled chrome, and at pill scale
 *  the marks' optical-size variance against a tile edge is at its most
 *  visible. */
export function ModelFamilyGlyph({
  modelId,
  size = 14,
  className,
}: {
  modelId: string
  size?: number
  className?: string
}) {
  const family = familyForModelId(modelId)
  const Glyph = family === 'unknown' ? null : FAMILY_GLYPHS[family]
  return (
    <span
      data-testid="model-family-glyph"
      data-family={family}
      aria-hidden="true"
      className={cn('inline-flex shrink-0 items-center justify-center', className)}
    >
      {Glyph ? <Glyph size={size} aria-hidden /> : <UnknownGlyph size={size} />}
    </span>
  )
}

/** Quiet muted tile with the family's monochrome mark. */
export function ModelFamilyTile({
  modelId,
  size,
  className,
}: {
  modelId: string
  size: FamilyTileSize
  className?: string
}) {
  const family = familyForModelId(modelId)
  const { glyph } = TILE_PX[size]
  const Glyph = family === 'unknown' ? null : FAMILY_GLYPHS[family]
  return (
    <span
      data-testid="model-family-tile"
      data-family={family}
      aria-hidden="true"
      className={cn(
        'inline-flex shrink-0 items-center justify-center bg-muted text-muted-foreground',
        TILE_BOX_CLASS[size],
        className,
      )}
    >
      {Glyph ? <Glyph size={glyph} aria-hidden /> : <UnknownGlyph size={glyph} />}
    </span>
  )
}

/** Cyan-tinted zap tile for the Auto posture (picker Auto row + the
 *  composer pill while auto-mode is active). */
export function AutoTile({ size, className }: { size: FamilyTileSize; className?: string }) {
  const { glyph } = TILE_PX[size]
  return (
    <span
      data-testid="model-family-tile-auto"
      aria-hidden="true"
      className={cn(
        'inline-flex shrink-0 items-center justify-center bg-[color-mix(in_oklch,var(--zs-accent)_12%,transparent)] text-(--zs-accent)',
        TILE_BOX_CLASS[size],
        className,
      )}
    >
      <Zap className="fill-current" style={{ width: glyph, height: glyph }} aria-hidden="true" />
    </span>
  )
}
