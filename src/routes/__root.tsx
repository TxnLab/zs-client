import { ClientOnly, HeadContent, Scripts, createRootRoute } from '@tanstack/react-router'
import type { ErrorComponentProps } from '@tanstack/react-router'
import { TanStackRouterDevtoolsPanel } from '@tanstack/react-router-devtools'
import { ZeroSignalDevtoolsTab } from '../chat/dev/devtools-host'
import { TanStackDevtools } from '@tanstack/react-devtools'
import { ArrowRight } from 'lucide-react'

import appCss from '../styles.css?url'
import { SessionProvider } from '../auth/session-provider'
import { AppStoreProvider } from '../state/provider'
import { AppQueryClientProvider } from '../operators/query-client'
import { useThemePreference } from '../lib/theme'
import { DiagnosticsShortcut } from '../diagnostics/keyboard-shortcut'
import { JournalMount } from '../diagnostics/journal-mount'
import { VersionToasterMount } from '../components/version-toaster-mount'
import { ZeroSignalWordmark } from '../components/zerosignal-logo'
import { MarketingLink } from '../components/marketing-link'
import { captureRailInvite } from '../rail/rail'

// Site-wide social-share + SEO metadata. Must stay on the root route, not a
// child route: SPA mode serves one static shell <head> for every route, so the
// *set* of meta tags has to be uniform or hydration mismatches. (A per-route
// <title> is fine; only the meta set is constrained.)
const OG_TITLE = 'ZeroSignal — Private AI for you and your tools'
const OG_DESCRIPTION =
  'Chat in the browser, or point your editor and agents at a local proxy. No account, paid per message.'
// Hardcoded, not derived: the head is emitted during the SPA-shell prerender,
// which has no request to read a host from. og:image and twitter:image must be
// absolute — X and LinkedIn drop the card image on a relative path, even though
// Slack, Discord and Facebook happen to resolve one.
const SITE_ORIGIN = 'https://zerosignal.ai'
// Served by the marketing front project, not by this app: root files are not
// on its proxy allowlist, so this repo's public/og-image.jpg never answers this
// URL. Renaming the image means shipping it in zerosignal-website first.
const OG_IMAGE = `${SITE_ORIGIN}/og-image.jpg`

export const Route = createRootRoute({
  // Before any child's redirect, which drops the query: an invite onto Solana
  // (?try=solana-devnet) usually arrives at /chat or /login with no session,
  // and /chat forwards a signed-out visitor to /login without it.
  beforeLoad: ({ location }) => {
    if (typeof window !== 'undefined') captureRailInvite(location.searchStr)
  },
  head: () => ({
    meta: [
      { charSet: 'utf-8' },
      { name: 'viewport', content: 'width=device-width, initial-scale=1' },
      { title: 'ZeroSignal' },
      { name: 'description', content: OG_DESCRIPTION },
      // iOS / standardized home-screen web app (standalone launch)
      { name: 'apple-mobile-web-app-capable', content: 'yes' },
      // Standardized alias; silences Chrome's apple-* deprecation warning.
      { name: 'mobile-web-app-capable', content: 'yes' },
      { name: 'apple-mobile-web-app-title', content: 'ZeroSignal' },
      // Companion to the theme-color tags in RootDocument's <head>; `default`
      // lets iOS tint the standalone status bar from theme-color instead of
      // forcing solid black. (This static tag can't itself switch per theme.)
      { name: 'apple-mobile-web-app-status-bar-style', content: 'default' },
      // Open Graph (Facebook, LinkedIn, iMessage, Slack, Discord…)
      { property: 'og:type', content: 'website' },
      { property: 'og:site_name', content: 'ZeroSignal' },
      { property: 'og:url', content: SITE_ORIGIN },
      { property: 'og:title', content: OG_TITLE },
      { property: 'og:description', content: OG_DESCRIPTION },
      { property: 'og:image', content: OG_IMAGE },
      { property: 'og:image:type', content: 'image/jpeg' },
      { property: 'og:image:width', content: '1200' },
      { property: 'og:image:height', content: '630' },
      { property: 'og:image:alt', content: OG_TITLE },
      // Twitter / X
      { name: 'twitter:card', content: 'summary_large_image' },
      { name: 'twitter:title', content: OG_TITLE },
      { name: 'twitter:description', content: OG_DESCRIPTION },
      { name: 'twitter:image', content: OG_IMAGE },
    ],
    links: [
      { rel: 'stylesheet', href: appCss },
      { rel: 'icon', type: 'image/svg+xml', href: '/favicon.svg' },
      { rel: 'icon', type: 'image/x-icon', href: '/favicon.ico' },
      // iOS ignores SVG for touch icons; must be a PNG (180x180, opaque).
      { rel: 'apple-touch-icon', href: '/apple-touch-icon.png' },
      // Web app manifest — drives Android's WebAPK install (home-screen name,
      // standalone display, adaptive/maskable icon) and reinforces the
      // iOS 16.4+ home-screen name (short_name: "ZeroSignal").
      { rel: 'manifest', href: '/site.webmanifest' },
    ],
  }),
  shellComponent: RootDocument,
  notFoundComponent: NotFound,
  errorComponent: RootError,
})

function NotFound() {
  // Viewport-proportional size for the corner bloom: grows with the screen but
  // clamped so it never gets tiny on a phone or a lost dot on a 5K display.
  // The box is centered exactly on the lower-right corner (offset by half its
  // size), so the glow emanates *out of* the corner rather than floating near
  // it — matching the corner glows on the marketing page (.zs-glow).
  const glowSize = 'clamp(38rem, 78vw, 92rem)'
  return (
    <main className="relative min-h-dvh overflow-hidden bg-background text-foreground">
      {/* Ambient cyan bloom, anchored to the lower-right corner. Breathes on the
          brand ease (scale + opacity from the corner); static under reduced-motion. */}
      <div
        aria-hidden
        className="pointer-events-none absolute z-0 motion-safe:animate-[zs-breathe_7s_var(--zs-ease)_infinite]"
        style={{
          width: glowSize,
          height: glowSize,
          right: `calc(${glowSize} / -2)`,
          bottom: `calc(${glowSize} / -2)`,
          background: 'radial-gradient(closest-side, var(--zs-glow), transparent 72%)',
        }}
      />

      {/* Centered content frame — keeps the composition from stranding the text
          against the far-left edge on ultra-wide screens (mirrors the marketing
          shell's centered max-width). Content stays left-aligned within it. */}
      <div className="relative mx-auto flex min-h-dvh w-full max-w-6xl flex-col justify-center px-[clamp(2rem,8vw,7.5rem)]">
        {/* Brand lockup, aligned to the content's left edge */}
        <MarketingLink
          to="/"
          aria-label="ZeroSignal home"
          className="absolute top-10 left-[clamp(2rem,8vw,7.5rem)] text-foreground"
        >
          <ZeroSignalWordmark className="h-[26px] w-auto" />
        </MarketingLink>

        <div className="max-w-xl">
          <p className="mb-[18px] font-mono text-[11px] uppercase tracking-[0.24em] text-(--zs-accent-soft)">
            404
          </p>
          <h1 className="mb-3.5 text-[clamp(2.75rem,4vw,4rem)] font-bold leading-[1.04] tracking-[-0.03em]">
            Route not found.
          </h1>
          <p className="mb-6 text-[clamp(1rem,1.1vw,1.125rem)] leading-[1.55] text-muted-foreground">
            We couldn&rsquo;t find the page at this address.
          </p>
          <MarketingLink
            to="/"
            className="inline-flex items-center gap-[7px] text-[15px] font-medium text-(--zs-accent-soft) hover:underline hover:underline-offset-2 [&_svg]:size-4"
          >
            Back to home
            <ArrowRight aria-hidden />
          </MarketingLink>
        </div>
      </div>
    </main>
  )
}

// Root error boundary. Without it, any error thrown while rendering a route
// bubbles up as TanStack Router's "wasn't caught by any route!" warning. Keep
// it provider-independent (no useSession) so it renders even when the failure
// originates in the session layer. A full reload re-runs the PRF bootstrap,
// which is the natural recovery path for the transient HMR context error this
// most often catches in dev.
// The router types `error` as whatever was thrown, which need not be an Error.
function RootError({ error }: ErrorComponentProps) {
  const message = error instanceof Error ? error.message : undefined
  return (
    <main style={{ padding: 16, fontFamily: 'system-ui, sans-serif' }}>
      <h1>Something went wrong</h1>
      <p style={{ color: '#888' }}>{message || 'Unexpected error'}</p>
      <p>
        <button type="button" onClick={() => window.location.reload()}>
          Reload
        </button>
      </p>
    </main>
  )
}

// Synchronous inline `process` / `global` shim. Injected at the top of
// <head> — before any <script type="module"> tag, so it runs before any
// ESM chunk is fetched or evaluated. Needed because
// vite-plugin-node-polyfills' banner-based injection is structurally
// broken on Vite 8 + Rolldown: the banner assigns `globalThis.process =
// …` in the importing module's BODY, which runs AFTER its imports
// (including the readable-stream CJS wrapper) have already evaluated.
//
// We unconditionally install a `process` object with every field any
// transitive dep is likely to read (browser, version, versions.node,
// env, nextTick, platform). Even if `vite-plugin-node-polyfills` later
// assigns its own shim via `globalThis.process = globalThis.process ||
// __process_polyfill`, the `||` short-circuit leaves ours in place.
const PROCESS_SHIM = `(function(){
  var p = globalThis.process;
  if (!p || typeof p.version !== 'string') {
    globalThis.process = {
      browser: true,
      version: '',
      versions: { node: '' },
      env: {},
      argv: [],
      platform: 'browser',
      nextTick: function(fn){ queueMicrotask(fn) },
      on: function(){}, off: function(){}, emit: function(){},
      addListener: function(){}, removeListener: function(){},
      removeAllListeners: function(){}, listeners: function(){ return [] },
      cwd: function(){ return '/' },
      umask: function(){ return 0 },
      title: 'browser'
    };
  } else {
    if (typeof p.browser === 'undefined') p.browser = true;
  }
  if (typeof globalThis.global === 'undefined') globalThis.global = globalThis;
})();`

// Inlined theme bootstrap. Runs synchronously in the document head so the
// `.dark` class is on <html> before the first paint — avoids the
// light-to-dark flash. Resolution mirrors useThemePreference(): the saved
// 'hayai:theme' preference wins when set; an explicit 'system' follows
// prefers-color-scheme; unset/invalid falls through to the app default,
// dark (DEFAULT_PREF in src/lib/theme.ts). Keep in sync with
// src/lib/theme.ts — the storage key and default are duplicated by
// necessity because template-literal injection can't import.
const COLOR_SCHEME_SHIM = `(function(){
  try {
    var pref = null;
    try { pref = localStorage.getItem('hayai:theme'); } catch (e) {}
    var isDark =
      pref === 'light' ? false :
      pref === 'system' ? window.matchMedia('(prefers-color-scheme: dark)').matches :
      true;
    if (isDark) document.documentElement.classList.add('dark');
  } catch (e) {}
})();`

function ThemedShell({ children }: { children: React.ReactNode }) {
  useThemePreference()
  return (
    <>
      <JournalMount />
      <DiagnosticsShortcut />
      {/*
        Route content is rendered client-only so the static SPA shell and the
        client's first render agree on every route; without it, TanStack's SPA
        hydration mismatches the shell's pre-completed route boundary. Must stay
        wrapped.
      */}
      <ClientOnly>{children}</ClientOnly>
      <VersionToasterMount />
    </>
  )
}

function RootDocument({ children }: { children: React.ReactNode }) {
  return (
    // suppressHydrationWarning: the COLOR_SCHEME_SHIM in <head> can add
    // `class="dark"` to <html> before React hydrates, which the prerendered
    // markup doesn't carry. The diff is intentional — we don't want SSR to
    // commit a colour-scheme class because that can't read user preferences.
    <html lang="en" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: PROCESS_SHIM }} />
        <script dangerouslySetInnerHTML={{ __html: COLOR_SCHEME_SHIM }} />
        {/*
          Standalone status-bar / browser-chrome tint. Declared here rather than
          in the route head() meta array because TanStack de-dupes meta by
          `name`, which would collapse these two theme-color entries into one.
          iOS 15+ tints the home-screen web app status bar from theme-color and
          auto-picks a readable text colour from the tint's luminance, so light
          and dark each get correct contrast. Values mirror `--background`
          (light/dark) in styles.css. Note: media queries follow the OS
          prefers-color-scheme, not the in-page `hayai:theme` override.
        */}
        <meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)" />
        <meta name="theme-color" content="#09090b" media="(prefers-color-scheme: dark)" />
        <HeadContent />
      </head>
      <body>
        <SessionProvider>
          <AppQueryClientProvider>
            <AppStoreProvider>
              <ThemedShell>{children}</ThemedShell>
            </AppStoreProvider>
          </AppQueryClientProvider>
        </SessionProvider>
        <TanStackDevtools
          config={{ position: 'bottom-right' }}
          plugins={[
            {
              name: 'Tanstack Router',
              render: <TanStackRouterDevtoolsPanel />,
            },
            ...(import.meta.env.DEV
              ? [{ name: 'ZeroSignal', render: <ZeroSignalDevtoolsTab /> }]
              : []),
          ]}
        />
        <Scripts />
      </body>
    </html>
  )
}
