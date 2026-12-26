import {
  AppWindow,
  CircleUserRound,
  Database,
  KeyRound,
  Lock,
  Plug,
  Route,
  ShieldCheck,
  SlidersHorizontal,
  Type,
  Wrench,
  type LucideIcon,
} from 'lucide-react'

import { diagnosticsEnabled } from '../../diagnostics/enabled'
import { ROUTING_SETTINGS_LABEL } from '../../operators/routing-prefs'

export type SettingsCategoryId =
  | 'general'
  | 'account'
  | 'apps'
  | 'session'
  | 'text'
  | 'tools'
  | 'connectors'
  | 'routing'
  | 'privacy'
  | 'recovery'
  | 'storage'
  | 'developer'

export interface SettingsCategory {
  id: SettingsCategoryId
  label: string
  /** One-line description shown under the label in the mobile category
   *  list. Desktop sidebar shows just the label. */
  description: string
  icon: LucideIcon
  visible: () => boolean
}

const always = () => true

// One flat list, no group headers. Order follows the logic — preferences →
// generation → identity → security → advanced — so related items sit together.
export const CATEGORIES: readonly SettingsCategory[] = [
  {
    id: 'general',
    label: 'General',
    description: 'Version, theme and appearance',
    icon: SlidersHorizontal,
    visible: always,
  },
  {
    id: 'text',
    label: 'Text',
    description: 'System prompt and sampling',
    icon: Type,
    visible: always,
  },
  {
    id: 'tools',
    label: 'Tools',
    description: 'Web search and image generation',
    icon: Wrench,
    visible: always,
  },
  // Connectors. Only in
  // builds with the connectors flag: the literal, so the entry and the section's
  // lazy import in settings-modal.tsx fold away without it. Local folders go unnamed, as
  // the design's phone list has it: phones can't pick one.
  ...(import.meta.env.VITE_ZS_CONNECTORS === '1'
    ? [
        {
          id: 'connectors' as const,
          label: 'Connectors',
          description: 'Linear, Notion and Google Drive',
          icon: Plug,
          visible: always,
        },
      ]
    : []),
  {
    id: 'routing',
    label: ROUTING_SETTINGS_LABEL,
    description: 'Operator preferences and favorites',
    icon: Route,
    visible: always,
  },
  {
    id: 'privacy',
    label: 'IP Privacy',
    description: 'Relay routing and algod node',
    icon: ShieldCheck,
    visible: always,
  },
  {
    id: 'account',
    label: 'Account',
    description: 'Name and wallet address',
    icon: CircleUserRound,
    visible: always,
  },
  // App accounts (ZeroSignal Connect). The literal, so the entry and the lazy
  // import in settings-modal.tsx fold away in a build without it.
  ...(import.meta.env.VITE_ZS_CONNECT === '1'
    ? [
        {
          id: 'apps' as const,
          label: 'App accounts',
          description: 'Apps and agents you have set money aside for',
          icon: AppWindow,
          visible: always,
        },
      ]
    : []),
  {
    id: 'recovery',
    label: 'Recovery',
    description: 'Your 24-word phrase',
    icon: KeyRound,
    visible: always,
  },
  {
    id: 'session',
    label: 'Session',
    description: 'Inactivity timeout and posture',
    icon: Lock,
    visible: always,
  },
  // Storage — the planned home for chat-history data management
  // (Space used and Delete history are planned). Same-passkey backup/restore is
  // its first shipped item; the
  // meter + delete-all slot in alongside later. Nav order matches the
  // roadmap's "… Session · Storage · Developer".
  {
    id: 'storage',
    label: 'Storage',
    description: 'Sync, back up and restore',
    icon: Database,
    visible: always,
  },
  {
    id: 'developer',
    label: 'Developer',
    description: 'Diagnostics and debug tools',
    icon: Wrench,
    visible: diagnosticsEnabled,
  },
]

export function visibleCategories(): readonly SettingsCategory[] {
  return CATEGORIES.filter((c) => c.visible())
}

export function findCategory(id: SettingsCategoryId): SettingsCategory | undefined {
  return CATEGORIES.find((c) => c.id === id)
}
